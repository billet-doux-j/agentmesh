# AgentMesh 架构设计与分阶段实施手册

> **文档定位**：本文件是 AgentMesh（`<REPO_ROOT>`）项目的**总体架构蓝图与分步执行规范（Master Blueprint）**。  
> **动态进度与交接状态**不写在这里，请始终以 [`docs/PROGRESS.md`](./PROGRESS.md) 为准。

---

## 1. 项目愿景与核心目标

打造一个可扩展的 **Windows 多 AI-Agent 编排中枢（AgentMesh）**，采用「**本地编排中枢 Daemon + 标准 MCP 插件 + Windows 轻量监控面板**」的三层解耦架构：

### 一期核心目标（Antigravity 控制 DeepSeek Harness）
1. **实时额度与模型感知**：Antigravity（主 Agent）能够实时查询 DeepSeek Harness（`dsh`，副 Agent）内的全部可用模型、能力画像及真实剩余额度，覆盖三大渠道 + 本地预算：
   - DeepSeek 官方账号 / DSH 客户端内置额度（含 `.dshw-usage.json` 余额/今日消耗/峰谷信息）
   - DeepSeek 官方 API Key 余额（只读调用 `GET https://api.deepseek.com/user/balance`）
   - 反代 WorkBuddy（`dsh-connect-workbuddy` 插件提供的模型列表、积分倍率及 `.workbuddy-pool.cn.json` 账号池/积分读数）
   - 本地 Token 统计与用户自定义日/月预算红线（含 `our-free-model` 可用性参考）
2. **自主模型路由 + 硬规则兜底**：面板可配置模型能力画像与性价比等级，同时支持用户硬规则（余额阈值自动降级、单测/文档强制低价模型、单任务预算封顶）；主 Agent 在通过硬规则过滤的候选集中自主择优。
3. **安全工作区选择与 Git Worktree 隔离并行**：支持「手动白名单 + 授权父目录自动扫描/新建子项目」；Git 仓库并行子任务自动创建独立 `git worktree` 隔离修改、验收后合并，非 Git 目录自动退化为串行锁。
4. **深度任务协作与可控审批**：
   - 支持**计划审批模式（默认）**与**全自动模式**一键切换；
   - 支持**结构化交接包**（目标/约束/验收命令 → 改动文件、diff 摘要、测试输出、Token 与费用）；
   - 支持基于 `session_id` 的**同会话多轮返工**；
   - 支持**按需分页查看详细过程日志**（默认精简返回，保护主 Agent 上下文）；
   - 支持一次性提交**子任务依赖链（DAG）**，前置完成自动触发下游节点。

### 长期扩展目标（二期 / 三期）
- **横向扩展副 Agent**：通过统一 `WorkerAdapter` 接口接入 Claude Code、Codex CLI、OpenCode、Gemini CLI、Cursor 及通用 ACP 协议 Agent。
- **主/副角色互换**：核心引擎不绑定 Antigravity，任何支持 MCP 的 Agent 接入 `agentmesh` MCP Server 后均可担任主大脑，反向编排其他 Agent（包括接入 `AntigravityWorkerAdapter`）。

---

## 2. 已确认决策与本机环境基线（无需向用户重复询问）

### 2.1 用户已确认的产品与技术决策
| 维度 | 已拍板方案 |
| :--- | :--- |
| **项目名称与路径** | `agentmesh`，仓库根目录 `<REPO_ROOT>` |
| **产品形态** | 混合形态：Antigravity 插件（MCP + Skill + Rules）+ Windows 轻量桌面监控面板 |
| **DSH 控制方式** | 优先底层官方协议/插件接口（Cordis Bridge 插件主通道 + ACP/Headless 兜底），不走模拟点击 |
| **额度来源** | DSH 账号/客户端内置额度 + DeepSeek API Key 余额 + 反代 WorkBuddy 积分与账号池 + 本地 Token/自定义预算 |
| **模型路由** | 能力画像 + 额度感知（主 Agent 自主选型）+ 用户硬规则兜底 |
| **工作区安全** | 白名单登记 + 指定父目录自动发现/新建；拦截系统及敏感目录 |
| **并发防冲突** | Git Worktree 隔离并行，非 Git 目录自动退化为串行 |
| **审批策略** | 默认计划审批（展示拆分、模型、工作区、预估消耗待确认），支持面板一键切全自动 |
| **协作深度** | 结构化交接包 + 同会话 `session_id` 多轮返工 + 按需轨迹查询 + DAG 依赖编排 |
| **技术栈** | TypeScript Monorepo（Node 24 / Bun）+ React/Vite 监控面板；Phase 2 再安装 Rustup 打包 Tauri v2 托盘壳 |

### 2.2 目标环境基线（Windows x64 参考配置）
- **OS**：Windows x64（PowerShell）
- **Node.js**：`v24.x`（`node` 在 `PATH` 中，支持内置 `node:sqlite`）
- **Bun**：`1.4.x`（Workspace 依赖管理与脚本执行）
- **Git**：`2.40+`（支持 `git worktree` 并行隔离）
- **Rust / Cargo + MSVC Build Tools**：打包 `apps/desktop/src-tauri` Tauri v2 桌面壳时所需
- **DSH Desktop 安装目录（`<DSH_INSTALL_DIR>`）**：如 `%LOCALAPPDATA%\Programs\DeepSeek Harness`、`C:\Program Files\DeepSeek Harness` 或环境变量 `DSH_INSTALL_DIR` 指定路径（验证版本 `DeepSeek Harness 0.2.2-rc.5`）
- **DSH 数据根目录（`$DSH_HOME`）**：`%USERPROFILE%\.dsh`
  - Desktop Profile：`%USERPROFILE%\.dsh\profiles\desktop\`（`package.json`、`cordis.yml`、`cordis.patch.yml`）
  - 内置运行时信息：`%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\runtime.json`
  - 会话目录：`%USERPROFILE%\.dsh\sessions\--<encoded-path>--\session-<uuid>\`
  - 关键内置模块（`@deepseek-ai/*`）：`dsh-acp`、`dsh-acp-app`、`dsh-headless`、`dsh-sdk-jsonrpc-server`、`dsh-llm`、`dsh-llm-deepseek`、`dsh-llm-deepseek-account`、`dsh-llm-deepseek-api-key`、`dsh-llm-pi-ai`、`dsh-token-meter`、`dsh-session`、`dsh-session-persistence-jsonl`、`dsh-session-query-sqlite`、`dsh-api-session-controller`、`dsh-api-workspace-controller`、`dsh-api-settings-controller`
  - 可选相关插件：
    - `dsh-connect-workbuddy`：WorkBuddy 模型接入、积分倍率、多账号池与 `.workbuddy-pool.cn.json`
    - `dsh-whale-widget`：写入 `.dshw-usage.json`（含 `lastBalance`、`todayUsage`、`history`、逐轮 `events`）
    - `our-free-model`：`availability.json`、`catalog.json`、`stats.json`
- **已知踩坑提醒**：
  - 直接用系统 `node` 执行 `%USERPROFILE%\.dsh\profiles\node_modules\@deepseek-ai\dsh\lib\bin.js` 会触发 symlink 解析导致的 `ERR_MODULE_NOT_FOUND`（`dsh-app-boot`）；启动 CLI/Headless 时必须通过 `<DSH_INSTALL_DIR>` 内置入口（`ELECTRON_RUN_AS_NODE=1`）运行。
  - **严格保密底线**：严禁读取、打印、记录或提交 `%USERPROFILE%\.dsh\.credentials.yaml` 与 `%USERPROFILE%\.dsh\workbuddy-vault` 中的任何密钥/Token！

---

## 3. 系统总体架构

```mermaid
flowchart TD
    subgraph MasterLayer["主 Agent 层（支持主副互换）"]
        AGY["Antigravity（一期主 Agent）"]
        FutureMaster["未来主 Agent（Claude Code / Codex / DSH）"]
    end

    subgraph PluginLayer["Antigravity 插件包（packages/agy-plugin）"]
        Skill["Orchestrator Skill（拆解/路由/验收规范）"]
        MCP["MCP Server（Stdio / Streamable HTTP）"]
    end

    subgraph CoreLayer["本地编排中枢（packages/core-daemon）"]
        Router["能力画像与规则路由引擎"]
        Quota["三合一额度聚合器"]
        DAG["DAG 任务编排与状态机"]
        Workspace["工作区白名单与 Git Worktree 管理器"]
        Approval["计划审批闸门（manual / auto）"]
        Store["SQLite 状态库（node:sqlite）"]
    end

    subgraph UILayer["Windows 监控面板（apps/desktop）"]
        WebUI["React + Vite 面板（Phase 1 起可用）"]
        Tauri["Tauri v2 托盘与窗口壳（Phase 2 集成）"]
    end

    subgraph WorkerLayer["副 Agent 适配层"]
        DSHAdapter["packages/adapter-dsh（一期）"]
        FutureAdapter["Claude / Codex / ACP / Antigravity Adapter（三期）"]
    end

    subgraph DSHRuntime["DeepSeek Harness (<DSH_INSTALL_DIR>)"]
        Bridge["packages/dsh-bridge-plugin（主通道：Cordis 插件）"]
        Headless["DSH ACP / JSON-RPC Headless（兜底通道）"]
        Models["DeepSeek 账号 / API Key / WorkBuddy 反代 / 免费模型"]
    end

    AGY --> Skill
    AGY --> MCP
    FutureMaster -.-> MCP
    MCP --> CoreLayer
    UILayer <-->|"HTTP + WebSocket (127.0.0.1)"| CoreLayer
    CoreLayer --> DSHAdapter
    CoreLayer -.-> FutureAdapter
    DSHAdapter --> Bridge
    DSHAdapter -.-> Headless
    Bridge --> Models
    Headless --> Models
```

---

## 4. 核心数据模型与接口契约

### 4.1 标准化额度与模型快照（`ModelQuotaSnapshot`）

```typescript
export interface ModelQuotaSnapshot {
  workerId: string;           // e.g. "dsh-desktop"
  providerId: string;         // "deepseek-account" | "deepseek-api" | "workbuddy-cn" | "our-free-model" | ...
  modelId: string;            // 完整模型标识
  displayName: string;
  availability: 'ok' | 'throttled' | 'exhausted' | 'offline' | 'unknown';
  quota: {
    source: 'provider_api' | 'agent_native' | 'local_budget';
    remainingAmount?: number;
    unit: 'CNY' | 'USD' | 'credits' | 'tokens' | 'requests';
    resetWindow?: string;
    creditMultiplier?: number; // WorkBuddy 积分倍率
    note?: string;             // 如峰谷时段提示、账号池状态摘要
    refreshedAt: string;       // ISO 8601
  };
  localBudget: {
    dailyUsedCost: number;
    dailyLimitCost?: number;
    monthlyUsedCost: number;
    monthlyLimitCost?: number;
  };
  capabilities: {
    tags: string[];            // ["coding", "refactor", "test", "docs", "fast", "reasoning", "vision"]
    costTier: 'free' | 'low' | 'medium' | 'high';
    qualityTier: 1 | 2 | 3 | 4 | 5;
  };
}
```

### 4.2 统一副 Agent 适配器接口（`WorkerAdapter`）

```typescript
export interface WorkerAdapter {
  readonly workerId: string;
  readonly kind: 'dsh' | 'acp' | 'claude-code' | 'codex' | 'antigravity' | 'custom';
  healthCheck(): Promise<WorkerHealth>;
  listModelsAndQuotas(): Promise<ModelQuotaSnapshot[]>;
  startTask(input: StartTaskInput): Promise<TaskRunHandle>;
  continueSession(input: ContinueSessionInput): Promise<TaskRunHandle>;
  getTrace(sessionId: string, filter?: TraceFilter): Promise<TracePage>;
  cancel(sessionId: string): Promise<void>;
}
```

### 4.3 面向主 Agent 的 10 个标准 MCP 工具

| # | 工具名 | 核心职责 | 关键输入 / 输出 |
| :-: | :--- | :--- | :--- |
| 1 | `list_workers_and_quotas` | 查询所有在线副 Agent、可用模型画像、有效硬规则与实时额度 | 输出过滤后候选模型 + 被规则屏蔽的原因说明 |
| 2 | `list_workspaces` | 查询白名单项目与自动扫描父目录下的项目列表 | 支持关键词/技术栈筛选；返回路径、是否 Git 仓库、简介 |
| 3 | `ensure_workspace` | 在已授权父目录下新建项目目录（可选 `git init`） | 输入 `parentRootId`, `dirName`, `initGit`；越权路径直接拒绝 |
| 4 | `submit_execution_plan` | 提交单任务或 DAG 执行计划 | `nodes[]` 含 `id`, `dependsOn`, `workspaceId`, `workerId`, `modelId`, `taskType`, `goal`, `constraints`, `verifyCommands`, `budgetCap`, `routingReason`；`manual` 模式挂起待审，`auto` 模式立即执行 |
| 5 | `get_plan_status` | 查询计划拓扑进度、各节点状态与累计消耗 | 精简 JSON，控制 token 体积 |
| 6 | `get_task_result` | 获取单节点结构化交接包 | 返回 `sessionId`, `summary`, `changedFiles`, `diffStat`, `diffPreview`, `verifyResults`, `usage`, `worktreeBranch` |
| 7 | `continue_task_session` | 基于 `sessionId` 同会话多轮返工 | 复用原 worktree 与上下文，输入 `feedback` 与可选新 `verifyCommands` |
| 8 | `get_task_trace` | 按需分页拉取详细执行轨迹 | 支持 `cursor`, `limit`, `onlyErrors`, `includeToolCalls` |
| 9 | `merge_task_worktree` | 合并验收通过的 worktree 分支并清理 | 支持 `mode: "squash" \| "merge" \| "keep_branch"`；冲突时返回冲突文件清单 |
| 10 | `cancel_task_or_plan` | 中止单个任务或整个计划并回收资源 | 支持 `keepBranch?: boolean` |

### 4.4 DAG 与子任务状态机

```mermaid
stateDiagram-v2
    [*] --> PendingApproval: 提交计划（manual 模式）
    [*] --> Queued: 提交计划（auto 模式）
    PendingApproval --> Queued: 用户批准
    PendingApproval --> Cancelled: 用户拒绝
    Queued --> WaitingDeps: 前置依赖未完成
    WaitingDeps --> Ready: 前置节点全部完成
    Queued --> Ready: 无前置依赖
    Ready --> Running: 分配 Worktree/锁并派发副 Agent
    Running --> NeedsReview: 副 Agent 交卷
    NeedsReview --> Running: continue_task_session 返工
    NeedsReview --> Completed: 验收通过（可选合并 Worktree）
    Running --> Failed: 超时 / 报错 / 超预算
    Failed --> Ready: 降级模型或重试
    Failed --> Cancelled: 达到重试上限或取消
```

### 4.5 计划审批与安全边界规则
- **审批模式切换**：`manual`（默认，审批卡片展示每个节点的模型、工作区、预算上限，允许用户修改模型/工作区后批准或拒绝）↔ `auto`（硬规则校验通过直接调度）。
- **硬规则引擎（Daemon 强制校验，主 Agent 不可绕过）**：
  1. 渠道剩余额度低于阈值 → 禁用或自动推荐降级模型；
  2. 指定 `taskType`（如 `unit-test` / `docs` / `lint`）→ 限制仅允许 `costTier` ∈ `['free', 'low']`；
  3. 路径必须在登记白名单或已授权扫描父目录下，严格拦截 Windows 系统盘关键目录、`.ssh`、`.dsh`、`.gemini` 等敏感目录；
  4. 单任务预算超限或达到 `maxTurns` 自动熔断。

---

## 5. Monorepo 目录规划

```text
<REPO_ROOT>\
├── AGENTS.md                        # Antigravity 自动加载的工作区规则（启动/分步/交接强制规范）
├── README.md                        # 项目简介与快速上手
├── package.json                     # npm/bun workspaces 根配置
├── tsconfig.base.json               # 共享 TypeScript 严格编译配置
├── .gitignore
├── .agents/
│   └── skills/
│       └── agentmesh-handoff/
│           └── SKILL.md             # 阶段交接与上下文续接 SOP 技能
├── docs/
│   ├── ARCHITECTURE_PLAN.md         # 本文件（架构总蓝图与任务拆解）
│   ├── PROGRESS.md                  # 实时状态检查点与最新交接快照（单一事实源）
│   └── SESSION_LOG.md               # 历史会话精简归档日志
├── packages/
│   ├── shared/                      # Zod Schema、核心类型、状态枚举、协议常量
│   ├── core-daemon/                 # 本地编排中枢（Hono/Fastify + WS + node:sqlite + DAG + Worktree + 规则引擎）
│   ├── dsh-bridge-plugin/           # 挂载到 DSH Desktop 的轻量 Cordis Bridge 插件（本地 127.0.0.1 + Shared Secret）
│   ├── adapter-dsh/                 # DSH Adapter（Bridge 客户端 + Headless/ACP 兜底 + 四路额度探测器）
│   ├── mcp-server/                  # 标准 MCP Server（Stdio + Streamable HTTP，供 Antigravity 与未来主 Agent 共用）
│   └── agy-plugin/                  # Antigravity 插件（plugin.json + mcp_config.json + skills/ + rules/）
└── apps/
    └── desktop/                     # React + Vite + Tailwind 监控面板（Phase 2 追加 src-tauri）
```

---

## 6. 分阶段可执行任务拆解（Phase 0 → Phase 3）

> **执行原则**：严格按任务 ID 顺序推进；每完成一个任务即运行验收标准、更新 `docs/PROGRESS.md` 并做一次清晰的 Git Commit。标有 `★ 建议交接点` 的位置是天然的上下文切换点。

### Phase 0：DSH 技术验证（Spike）与 Monorepo 基建
目标：先用最小代码打通 DSH Desktop（`0.2.2-rc.5`）的真实内部 API，消除最大技术不确定性。

- **`P0-1` 初始化 TypeScript Monorepo 骨架**
  - **交付物**：根 `package.json`（workspaces）、`tsconfig.base.json`、`packages/shared` 初始包（含 `ModelQuotaSnapshot`、`WorkerAdapter`、Plan/Task/Rule/Workspace 核心 Zod Schema）及单元测试脚手架。
  - **验收**：`bun install`（或 `npm install`）成功，`packages/shared` 类型检查与基础单测全通过。
- **`P0-2` 探明 DSH `0.2.2-rc.5` Cordis 服务与 Headless/ACP 启动方式（只读代码调查）**
  - **交付物**：只读检查 `<DSH_INSTALL_DIR>` 与 `@deepseek-ai/dsh-*` 公开模块导出的 Cordis 服务名（模型列表、会话创建/发送/续聊、Token 统计、`dsh-connect-workbuddy` 与 `dsh-whale-widget` 数据读取方式）以及 `dsh-acp` / `dsh-headless` 在本机正确的调用命令；把实测接口笔记沉淀到 `docs/DSH_INTEGRATION_NOTES.md`（脱敏）。
  - **验收**：文档清晰列出已验证的服务名、方法签名、以及 Headless 正确启动命令。
- **`P0-3` 开发并验证 `packages/dsh-bridge-plugin` 最小原型**
  - **交付物**：轻量 Cordis 插件，仅监听 `127.0.0.1:<port>` + 本地随机 token 鉴权（写入安全本地 runtime 文件，绝不入 Git），提供 `/health`、`/models`、`/quotas`、`/tasks/start`、`/tasks/continue`、`/tasks/:sessionId/trace`、`/tasks/:sessionId/cancel`。
  - **安全前置**：挂载到 `%USERPROFILE%\.dsh\profiles\desktop` 前自动备份 `package.json` 与 `cordis.patch.yml`，并记录回滚脚本。
  - **验收**：DSH Desktop 启动后成功加载插件；通过脚本调通 `/models`（看到 DeepSeek 与 WorkBuddy 模型）、`/quotas`（拿到真实额度读数），并在临时测试目录跑通 1 次简单任务 + 1 次同 `session_id` 追问。
- **`P0-4` 验证 DSH Headless / ACP 兜底通道**
  - **交付物**：`packages/adapter-dsh` 中实现兜底执行器（当 Bridge 不可达时调用 DSH Headless/ACP）与最小 smoke test。
  - **验收**：关闭 Bridge 模拟降级时，测试脚本仍能通过兜底通道执行 1 个只读任务并收回结构化结果。  
  - **★ 建议交接点（Phase 0 完成）**：总结验证结果、更新 `docs/PROGRESS.md`，开启新对话进入 Phase 1。

---

### Phase 1：编排中枢 + DSH Adapter + Antigravity 插件（端到端闭环）
目标：在 Antigravity 里发一个复杂任务，完整跑通「查额度/模型 → 选工作区 → 拆 DAG → 审批/自动派发 → Worktree 并行执行 → 返工 → 合并代码」。

- **`P1-1` 实现 `packages/adapter-dsh` 完整版与四路额度探测器**
  - **交付物**：
    1. Bridge 主通道客户端 + Headless 兜底切换逻辑；
    2. 四路额度聚合器：DSH 账号/`.dshw-usage.json` + DeepSeek API `/user/balance`（TTL 缓存）+ `dsh-connect-workbuddy` / `.workbuddy-pool.cn.json` + 本地 SQLite 消耗/自定义预算 + `our-free-model` 状态；
    3. 标准化 `ModelQuotaSnapshot` 输出与单测。
  - **验收**：单测覆盖 4 路额度归一化、缓存与异常降级；本机联调返回真实脱敏快照。
- **`P1-2` 实现 `packages/core-daemon` 存储层、工作区管理与 Git Worktree 引擎**
  - **交付物**：
    1. SQLite 状态库（`node:sqlite` / `better-sqlite3`）存储 workspaces、routing_rules、model_profiles、budgets、plans、tasks、usage_ledger；
    2. 工作区白名单 + 授权父目录自动扫描 + 敏感路径硬拦截 + `ensure_workspace`；
    3. Git Worktree 管理器（创建隔离 worktree、提取 `diff --stat`/预览、执行 `verifyCommands`、squash/merge/keep_branch 合并与清理、冲突检测、非 Git 目录自动串行锁）。
  - **验收**：集成测试在临时 Git 仓库中并行跑 2 个互斥修改任务并无冲突合并，同时验证非 Git 目录串行锁与越权路径拦截。
- **`P1-3` 实现能力画像 + 硬规则路由引擎、DAG 调度器与审批闸门**
  - **交付物**：
    1. 能力画像管理与硬规则校验器（预算红线、任务类型限价、额度不足降级提示）；
    2. DAG 拓扑校验（环检测）、依赖就绪触发器、状态机持久化、失败重试/降级与取消清理；
    3. `manual` / `auto` 审批闸门与本地 HTTP REST + WebSocket 实时事件推送 API（供 MCP Server 和监控面板共用）。
  - **验收**：用 Mock WorkerAdapter 跑通包含 3 节点菱形 DAG（A → B/C 并行 → D）、`manual` 审批拦截与放行、同会话返工、硬规则拦截的完整自动化测试。  
  - **★ 建议交接点（Core Daemon 核心就绪）**
- **`P1-4` 实现 `packages/mcp-server` 与 `packages/agy-plugin`**
  - **交付物**：
    1. 实现 10 个标准 MCP 工具（支持 Stdio 与 Streamable HTTP 两种传输）；
    2. 按 Antigravity 官方插件规范编写 `packages/agy-plugin`（`plugin.json`、`mcp_config.json`、`skills/agentmesh-orchestrator/SKILL.md`、`rules/AGENTS.md`）与一键安装/注册脚本。
  - **验收**：用 MCP Inspector / 自动化客户端遍历全部 10 个工具；挂载进 Antigravity 后完成一次真实端到端测试（Antigravity → 查 dsh 额度与模型 → 选测试仓库 → 派发 2 个子任务 → 返工 1 次 → 合并 worktree）。  
  - **★ 建议交接点（Phase 1 端到端闭环完成）**

---

### Phase 2：Windows 监控面板与 Tauri v2 桌面托盘端
目标：交付高颜值、低资源占用的 Windows 可视化控制中心与托盘常驻体验。

- **`P2-1` 构建 `apps/desktop` React + Vite 监控面板核心页面**
  - **交付物**：
    1. **额度与模型总览页**：展示 DeepSeek 账号/API/WorkBuddy/免费模型实时余量、积分倍率、日/月预算进度条与一键刷新；
    2. **能力画像与路由规则页**：可视化编辑各模型能力标签、性价比、硬规则与默认降级链；
    3. **工作区管理页**：登记白名单项目、配置自动扫描父目录、查看活跃 Worktree；
    4. **任务中心与计划审批页**：可视化 DAG 节点图、审批模式一键切换（`manual` ↔ `auto`）、待审计划卡片（支持改模型/改工作区后批准或拒绝）、实时流式执行日志与费用汇总。
  - **验收**：Daemon 托管前端后通过浏览器完整走通「配置规则 → 审批计划 → 观看并行日志 → 查看日消耗报表」。
- **`P2-2` 集成 Tauri v2 Windows 桌面壳与系统托盘**
  - **交付物**：引导确认本机安装 Rustup + MSVC Build Tools，初始化 `apps/desktop/src-tauri`，实现系统托盘常驻、关闭最小化到托盘、审批待办原生 Windows Toast 通知、开机自启选项与 Daemon 生命周期托管（随托盘启停）。
  - **验收**：产出 Windows 可执行程序/安装包，双击运行后托盘常驻、自动拉起 Daemon、弹窗可审批 Antigravity 发来的计划。  
  - **★ 建议交接点（Phase 2 完成）**

---

### Phase 3：多 Agent 生态扩展与主/副角色互换
目标：验证架构的横向扩展能力，迈向通用多 Agent 编排平台。

- **`P3-1` 实现通用 `AcpWorkerAdapter`（支持任意 ACP 协议副 Agent）**
  - **验收**：接入至少 1 个支持 ACP 的外部 Agent 或通过 ACP 模式对接 DSH 跑通完整任务闭环。
- **`P3-2` 实现常见编码 Agent 适配器（如 Claude Code / Codex CLI / OpenCode）**
  - **验收**：同一张 DAG 执行计划中同时将子任务分别派发给 DSH 与第二个编码副 Agent，统一展示额度/消耗并成功合并各自 Worktree。
- **`P3-3` 主/副角色互换支持（`AntigravityWorkerAdapter` + 外部主 Agent MCP 接入指南）**
  - **验收**：编写文档并实测由另一个支持 MCP 的 Agent（如 DSH 或 Claude Code）连接 AgentMesh MCP Server 担任主大脑，调度副 Agent 完成任务。
