# DSH (`0.2.2-rc.5`) 集成调研笔记（只读脱敏验证）

> **调研时间**：`2026-12-04`  
> **目标环境**：Windows x64，`DeepSeek Harness Desktop v0.2.2-rc.5`（安装于 `<DSH_INSTALL_DIR>`，`$DSH_HOME` 位于 `%USERPROFILE%\.dsh`）  
> **隐私声明**：本文档严格脱敏，仅记录公开模块源码接口、数据结构 Schema 与本地命令行入口，不包含任何密钥、Token、账号 ID 或个人敏感信息。

---

## 1. 运行时与官方 CLI 启动方式（已解决 `ERR_MODULE_NOT_FOUND` 坑）

### 1.1 为什么之前直接跑 `node .../@deepseek-ai/dsh/lib/bin.js` 会报错
DSH Desktop 将完整的核心包（`@deepseek-ai/dsh-*` 含完整 TypeScript `src/` 与编译后 `lib/`）打包在 `<DSH_INSTALL_DIR>\resources\app.asar` / `<DSH_INSTALL_DIR>\resources\app\dsh\node_modules\@deepseek-ai\` 中，并通过 Electron 的 `ELECTRON_RUN_AS_NODE=1` 模式加载 `@deepseek-ai/dsh-desktop-host/lib/cli.js`。直接用系统 Node 执行 `$DSH_HOME/profiles/node_modules` 下的符号链接会缺少宿主包解析上下文，触发 `ERR_MODULE_NOT_FOUND (dsh-app-boot)`。

### 1.2 已验证的官方 CLI 入口
- **可执行入口**：`<DSH_INSTALL_DIR>\resources\runtime\cli\bin\dsh.cmd`
- **内置机制**：设置 `ELECTRON_RUN_AS_NODE=1`，调用 `<DSH_INSTALL_DIR>\DeepSeek Harness.exe --expose-internals "...\dsh-desktop-host\lib\cli.js" %*`
- **内置依赖版本**（`<DSH_INSTALL_DIR>\resources\runtime\versions.json`）：Node `24.21.0`、pnpm `11.28.5`
- **实测验证结果**：
  - `& "<DSH_INSTALL_DIR>\resources\runtime\cli\bin\dsh.cmd" --version` → `0.2.2-rc.5`（Exit 0）
  - `& "<DSH_INSTALL_DIR>\resources\runtime\cli\bin\dsh.cmd" --help` → 正常输出 profile / patch / plugin 帮助（Exit 0）

### 1.3 内置 Profile 模板与配置叠层顺序
来源：`@deepseek-ai/dsh-official-bundles/src/bundles.ts`、`@deepseek-ai/dsh/src/profile-boot.ts`

- 内置模板（`PROFILE_TEMPLATES`）：
  - `desktop`（Desktop App 专用）：`[@deepseek-ai/dsh-base, @deepseek-ai/dsh-web-app, ...用户安装插件]`
  - `web`：`[@deepseek-ai/dsh-base, @deepseek-ai/dsh-web-app]`
  - `acp`：`[@deepseek-ai/dsh-base, @deepseek-ai/dsh-acp-app]`
  - `headless`：`[@deepseek-ai/dsh-base, @deepseek-ai/dsh-headless]`
  - `sdk`：`[@deepseek-ai/dsh-base, @deepseek-ai/dsh-sdk-app]`
  - `sdk-minimal`：`[@deepseek-ai/dsh-sdk-minimal]`
- 配置叠层优先级（从低到高，后写覆盖前写，针对同 `id` 行做整块 `config` 替换）：
  1. 空根 `cordis.yml`（`[]`）
  2. `package.json` 中 `dsh.profile.bundles` 依次展开各插件声明的 `dsh.bundle.patch`（通常是 `./cordis.patch.yml`）
  3. Profile 自身 `cordis.patch.yml`
  4. 全局 `$DSH_HOME/cordis.patch.yml`（如存在）
  5. 命令行 `--patch <overlay.yml>`（可重复传入）

---

## 2. DSH Cordis 核心服务与方法签名（供 `P0-3` Bridge 插件使用）

所有核心服务均来自 `<DSH_INSTALL_DIR>\resources\app\dsh\node_modules\@deepseek-ai\`（Cordis `4.1.0`）。

### 2.1 模型注册与目录服务：`ctx.llm`（`@deepseek-ai/dsh-llm`）
- **服务名**：`llm`（类型 `LlmRuntime`）
- **核心只读方法**：
  - `ctx.llm.listProviders(): LlmProviderInfo[]` — 返回所有已注册的 provider 路由（如 `deepseek-account`、`deepseek-official`、`workbuddy`、`workbuddy-global`、pi-ai 自定义路由等）
  - `ctx.llm.listConfigurableProviders(): LlmConfigurableProvider[]` — 返回所有可配置 provider 目录
  - `ctx.llm.listModels(provider: string): Promise<LlmModelInfo[]>` — 返回该 provider 当前发布的模型列表（含 `id`, `name`, `description`, `inputModalities`, `badge`）
  - `ctx.llm.resolveModelInfo(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo>` — 返回精确模型能力元数据（`context.contextWindow`, `defaultMaxTokens`, `reasoning.efforts`, `reasoning.defaultEffort`, `inputModalities`）
  - `ctx.llm.resolveCallConfig({ provider, model, reasoningEffort?, maxTokens? }, signal?): Promise<LlmCallConfig>` — 校验路由与参数合法性
- **变更事件**：`ctx.on('llm/adapters-updated', () => void)`

### 2.2 会话与 Agent 驱动服务：`ctx.agents` + `ctx.sessions` + `ctx.sessionQuery`
- **关键架构结论（重要避坑）**：
  - **`SessionController.selectModel()`（`@deepseek-ai/dsh-api-session-controller`）会在后台调用 `ctx.agentDefaultModel.saveSelection()`，从而覆盖用户在桌面端 GUI 的默认模型！**
  - 因此 `packages/dsh-bridge-plugin` **不应**通过 `sessionController.selectModel()` 选模型，而应直接调用底层 **`ctx.agents.create()` / `ctx.agents.resume()`** + **`agent.model.select()`**，保证每次任务的模型选择严格隔离在单次 Session 内，对用户桌面端零副作用。
- **创建新任务会话（`ctx.agents.create`）**：
  ```ts
  import { brandString } from '@deepseek-ai/dsh-brand'
  import { installModelSelection } from '@deepseek-ai/dsh-agent'
  import { createUserMessage } from '@deepseek-ai/dsh-llm'
  import type { SessionId } from '@deepseek-ai/dsh-session'

  const sessionId = brandString<SessionId>(`agentmesh-${randomUUID()}`)
  const handle = await ctx.agents.create({
    sessionId,
    meta: { cwd: absoluteWorkspacePath },
    agentOptions: { provider, model, reasoningEffort },
    setup: (agentCtx) => {
      installModelSelection(agentCtx)
    },
  })
  // handle: { agent: Agent, dispose(): Promise<void> }
  ```
- **同会话续问 / 返工（`continueSession`）**：
  - 若 `handle` 仍在 Bridge 内存中存活：直接复用 `handle.agent`；如请求变更了模型，调用 `handle.agent.model.select({ provider, model, reasoningEffort })`。
  - 若 DSH 重启过（Session 已落盘为冷会话）：调用 `ctx.agents.resume({ resumeSessionId: sessionId, agentOptions, setup })`（需 `sessionPersistence` 与 `sessionQuery` 就绪）。
- **下发提示词、等待完成与取消**：
  - 发送任务：`agent.followup(createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } }))`
  - 等待当前轮次及所有子任务静默：`await agent.whenIdle()`（如需兼容内部子 Agent，可循环检查 `ctx.get('subagents')?.waitForTreeWork(agent)`）
  - 刷盘持久化：`await ctx.sessions.flush(agent.session)`
  - 取消进行中的轮次：`agent.cancel({ kind: 'user' })`（如需保留队列消息传 `{ keepInbox: true }`；`cause` 为 `{ kind: 'user' | 'parent' | 'disposed' }` 对象）
- **事件流与轨迹订阅**：
  - `ctx.on('session/event', (session, event) => ...)` — 过滤 `session === agent.session`。核心事件类型：
    - `turn/start` / `turn/end`（含 `data.reason`: `'completed' | 'error' | ...`）
    - `step/start` / `step/end`
    - `assistant/attempt` / `assistant/message`（含 `data.message.content` 文本/思考块与 `data.usage`）
    - `tool/call`（`callId`, `name`, `arguments`）
    - `tool/result`（注意过滤 `event.surfaceOp === 'append'` 避免压缩历史重复）
  - `ctx.on('agent/status', ({ agent, status }) => ...)` — `'idle' | 'running'`
  - `ctx.on('agent/error', ({ agent, error }) => ...)` — 捕获驱动级错误
  - 冷历史读取：遍历 `session.eventAt(SessionSeq(i))`（活会话）或 `ctx.sessionQuery.observeSession(sessionId)`（冷会话）。

### 2.3 工作区隔离、沙箱与无人值守审批控制
- **工作目录绑定（`@deepseek-ai/dsh-working-directory`）**：
  - `ctx.workingDirectory` 自动读取 `session.header.cwd` 并注入系统上下文；无需额外配置。
- **沙箱边界（`@deepseek-ai/dsh-sandbox-policy`）**：
  - `ctx.sandboxPolicy.resolve({ session })` 自动以 `session.header.cwd` 作为 `workspace-write` 的写入边界。
  - 可用 `setSandboxMode(agent.session, 'workspace-write' | 'read-only' | 'danger-full-access')` 按会话独立覆盖沙箱模式。
  - 若任务在 Git Worktree 目录执行且需写入主仓库 `.git/worktrees/...`，可调用 `ctx.sandboxPolicy.registerWritableRoot(agent.session, mainGitDir)` 临时授权（返回 disposer；注意 Windows 上该额外目录授权仅对文件工具生效，进程沙箱不继承，推荐由 Daemon 侧执行 Git 提交/合并操作）。
- **审批策略（`@deepseek-ai/dsh-user-approval`）**：
  - 自动化任务必须在启动前对 Session 调用 `setApprovalPolicy(agent.session, 'never')`（或通过 `ctx.on('approval/request', ...)` 拦截该 Session 的请求），防止副 Agent 挂起等待桌面 UI 弹窗。

### 2.4 Token 统计与 DeepSeek 官方账号余额服务
- **`ctx.tokenMeter`（`@deepseek-ai/dsh-token-meter`）**：
  - `ctx.tokenMeter.contextPressure(session)` → `{ pressureTokens?, contextWindow? }`
  - `ctx.tokenMeter.measure(session)` → 实时上下文消耗快照
  - 逐轮精准 Token 统计直接累加 `assistant/attempt` 与 `assistant/message` 的 `data.usage`（字段：`inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `reasoningTokens`, `totalTokens`，参照 `dsh-headless/src/json-stream.ts` 的 `addUsage` 逻辑）。
- **`ctx.deepseekAccount`（`@deepseek-ai/dsh-deepseek-account`，**必须可选读取**）**：
  - **⚠️ 关键避坑**：**严禁**将 `deepseekAccount` 写入插件静态 `inject` 数组（在 headless 或未启用账号服务的 profile 中会导致插件永远不加载）！必须用 `ctx.get('deepseekAccount')` 运行时按需读取。
  - `await account.getState()` → `{ status: 'signed-out' | 'credential-stored', links, attempt }`
  - `await account.getBalance({ version: '0.2.2-rc.5', locale: 'zh-CN', timezoneOffsetSeconds: 28800 })` →
    - 返回 `null`（未登录）
    - 或 `{ status: 'failed' }`
    - 或 `{ status: 'ready', value: AccountWallet[], bonusWallets: AccountWallet[] }`，其中 `AccountWallet = { currency: 'CNY' | 'USD', balance: string }`
  - **安全优势**：完全复用 DSH 内部账号服务，AgentMesh 无需触碰 `.credentials.yaml`！

### 2.5 宿主 WebServer 服务：`ctx.webServer`（`@deepseek-ai/dsh-host-webserver`）
- `ctx.webServer.getOrigin(): string` — 返回 DSH 宿主本地监听地址（如 `http://127.0.0.1:<port>`）
- `ctx.webServer.port` / `ctx.webServer.host` / `ctx.webServer.register(...)`
- **Bridge 架构建议**：`packages/dsh-bridge-plugin` 自行启动独立的本地 `node:http` 服务（仅监听 `127.0.0.1:<port>` + 随机 Bearer Token 落盘到用户目录运行态文件，绝不入 Git），同时在进程内通过 `ctx.get('webServer')?.getOrigin()` 只读访问同进程第三方插件注册的本地状态路由。

---

## 3. 四路额度与第三方插件数据源（已验证脱敏 Schema）

| 渠道 | 在线首选数据源（DSH Desktop 运行时） | 离线 / 兜底数据源（DSH 未运行时） | 关键字段 |
| :--- | :--- | :--- | :--- |
| **1. DeepSeek 官方账号** | `ctx.get('deepseekAccount')?.getBalance(...)` | `GET <webServerOrigin>/dsh-whale/balance.json` 或 `$DSH_HOME/.dshw-usage.json` | `value[].balance`, `bonusWallets[]`, `currency` (`CNY`/`USD`)；`.dshw-usage.json` 含 `date`, `lastBalance`, `todayUsage`, `history`, `accounting.books.<bookId>`, `events[]` |
| **2. DeepSeek API Key** | 独立只读调用 `GET https://api.deepseek.com/user/balance`（仅当用户在 AgentMesh 或环境变量显式配置只读余额查询 Key，或复用 `dsh-whale-widget` 余额读数；绝不直接读 `.credentials.yaml`） | 同左（带 TTL 缓存与异常降级） | `is_available`, `balance_infos[].{currency, total_balance, granted_balance, topped_up_balance}` |
| **3. WorkBuddy 反代 (`dsh-connect-workbuddy` v5.34.3)** | 经 `ctx.webServer.getOrigin()` 只读调用 loopback 路由：`GET /plugins/dsh-connect-workbuddy/usage?region=cn`、`GET /plugins/dsh-connect-workbuddy/pool?region=cn`、`GET /plugins/dsh-connect-workbuddy/account-credits?region=cn` | 读取 `$DSH_HOME/.workbuddy-pool.cn.json`（探活结果：`version`, `probes.<accountId>.{outcome, atMs, source, modelId, accountName, message}`）与 `cordis.patch.yml` 中的模型 `creditMultiplier` / `promos` 配置（**严禁读取 `workbuddy-vault`**） | `WorkBuddyWebCredits`: `{ total, packages: [{ packageName, remain, size, monthly, cycleRefreshMs?, expiresAtMs? }], expiringSoon, nearestExpiryMs? }`；`WorkBuddyWebPool`: `{ enabled, targetModelId, memberAccountIds, ... }`；模型倍率 `creditMultiplier` 与高峰/夜间折扣时段 |
| **4. 本地预算 + 免费模型 (`our-free-model`)** | AgentMesh Core Daemon SQLite 账本 + `$DSH_HOME/our-free-model/{availability,catalog,stats}.json` | 同左 | `availability.json`: `results.<modelId>.{state, source, at, stale}`, `lane.state`; `stats.json`: `models.<modelId>.{input, output, reasoning, cacheRead, calls, failed}`, `logical.{turns, failed, recovered}` |

---

## 4. 兜底通道调查：DSH ACP vs DSH Headless（供 `P0-4` 使用）

### 4.1 重要发现对比

| 维度 | `dsh --profile acp`（`@deepseek-ai/dsh-acp`） | `dsh --profile headless --json`（`@deepseek-ai/dsh-headless`） |
| :--- | :--- | :--- |
| **协议** | 标准 ACP（`@agentclientprotocol/sdk` JSON-RPC 2.0 over stdio NDJSON） | 一次性 CLI 进程，stdout 输出 NDJSON 流 |
| **登录态 / 凭据继承** | **保留** `credentials`、`authorization`、`deepseek-account`（可直接复用已登录的 DeepSeek 账号与 API Key！） | **默认禁用** `credentials`、`authorization`、`deepseek-account`（`dsh-headless/cordis.patch.yml` 显式设 `disabled: true`，仅依赖环境变量如 `DEEPSEEK_API_KEY`，除非追加 `--patch` 重新启用） |
| **动态切模型** | 支持 `session/setConfigOption`（`configId: 'model'`, `value: JSON.stringify([provider, model])`） | 不支持命令行 flag 切模型，需通过 `--patch <temp.yml>` 覆盖 `agent-default-model` 行 |
| **多轮同会话追问** | 原生支持 `session/new`（带 `cwd`）→ `session/resume` → 多次 `session/prompt` | 支持 `--session-id <id>` 恢复已有持久化 Session（要求 `cwd` 完全一致） |
| **取消与审批** | 原生 `session/cancel` 与 `session/requestPermission` 回调 | 进程级信号中止 + `--permission-mode workspace-write --approval-policy never` |
| **WorkBuddy 支持** | 默认 `acp` 模板仅含 `dsh-base + dsh-acp-app`；如需在兜底通道支持 WorkBuddy，可创建专用 profile 或加装 `dsh-connect-workbuddy` | 同左 |

### 4.2 推荐兜底策略（`P0-4` 与 `P1-1`）
1. **第一兜底通道（首选）：DSH ACP 模式**
   - 启动命令：
     ```powershell
     & "<DSH_INSTALL_DIR>\resources\runtime\cli\bin\dsh.cmd" --profile acp
     ```
   - 协议流程：`initialize` → `session/new({ cwd, mcpServers: [] })`（或 `session/resume({ sessionId, cwd })`）→ 可选 `session/setConfigOption({ sessionId, configId: 'model', value: JSON.stringify([provider, model]) })` → `session/prompt(...)` → 监听 `session/update` 通知直至返回 `stopReason`。
   - 优势：无需环境变量暴露密钥、天然支持多轮会话与中途取消、且代码可直接复用到 Phase 3 的通用 `AcpWorkerAdapter`（`P3-1`）！
2. **第二兜底通道（一次性无状态降级）：DSH Headless `--json` 模式**
   - 启动命令（在目标 `cwd` 下执行）：
     ```powershell
     & "<DSH_INSTALL_DIR>\resources\runtime\cli\bin\dsh.cmd" --profile headless --patch <optional-model-overlay.yml> --json --permission-mode workspace-write --approval-policy never "<task>"
     ```
   - 续聊命令：追加 `--session-id <sessionId>`。
   - 关键 NDJSON 事件类型（`dsh-headless/src/json-stream.ts`）：
     - `{"type":"session","sessionId":"...","cwd":"..."}`
     - `{"type":"status","phase":"turn_start"|"step_start"|"step_end"|"turn_end","turn":1,"step":1,"usage":{...},"reason":...}`
     - `{"type":"thinking","text":"..."}` / `{"type":"text","text":"..."}`
     - `{"type":"tool_call","callId":"...","tool":"...","input":{...}}`
     - `{"type":"tool_result","callId":"...","status":"completed"|"error","result":"..."}`
     - `{"type":"final","sessionId":"...","reason":...,"text":"..."}`
     - `{"type":"error","message":"..."}`

---

## 5. `P0-3` 插件挂载规范与安全回滚方案

### 5.1 插件包清单规范（参照 `dsh-whale-widget` 与 `dsh-connect-workbuddy`）
`packages/dsh-bridge-plugin` 需提供：
- `package.json`：
  ```json
  {
    "name": "@agentmesh/dsh-bridge-plugin",
    "type": "module",
    "main": "./dist/index.js",
    "exports": {
      ".": "./dist/index.js",
      "./cordis.patch.yml": "./cordis.patch.yml",
      "./package.json": "./package.json"
    },
    "dsh": {
      "bundle": {
        "patch": "./cordis.patch.yml"
      }
    }
  }
  ```
- `cordis.patch.yml`：
  ```yaml
  - insert:
      - id: agentmesh-dsh-bridge
        name: '@agentmesh/dsh-bridge-plugin'
  ```
- Cordis 插件入口规范：
  - 使用 `export const name = 'agentmesh-dsh-bridge'`
  - **不要**把 `deepseekAccount` / `webServer` 放进顶层 `inject`；仅将基础核心服务 `['llm', 'agents', 'sessions']` 或局部 `ctx.inject(...)` 声明，其余可选服务统一 `ctx.get(...)` 读取。
  - 在 `ctx.effect(...)` 中启动并清理本地 `127.0.0.1` HTTP 服务器与活跃 Session 资源，支持插件热重载/卸载不泄露端口。

### 5.2 `P0-3` 挂载前置安全操作（操作前必做）
1. 备份 `%USERPROFILE%\.dsh\profiles\desktop\package.json` 与 `%USERPROFILE%\.dsh\profiles\desktop\cordis.patch.yml` 到带时间戳的备份文件，并登记在 `docs/PROGRESS.md` 第 4 节。
2. 优先使用官方 CLI 链接挂载：
   ```powershell
   & "<DSH_INSTALL_DIR>\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add link:<REPO_ROOT>\packages\dsh-bridge-plugin
   ```
3. 一键回滚命令（同时备份原始文件兜底）：
   ```powershell
   & "<DSH_INSTALL_DIR>\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop remove @agentmesh/dsh-bridge-plugin
   ```
