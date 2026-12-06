# AgentMesh 会话归档日志（Append-Only Session Log）

> 本文件仅用于按时间顺序归档已完成对话的精简记录，保持 `docs/PROGRESS.md` 始终轻量化。  
> **新对话启动时默认不需要读取本文件**，仅在排查历史决策或回溯旧上下文时按需查看。

---

## 归档模板

```markdown
## Session #N — YYYY-MM-DD（Phase X: 任务范围）
- **完成任务**：`PX-Y`, `PX-Z`
- **关键提交**：`<commit-hash> <message>`
- **核心产出**：关键文件路径列表
- **关键结论/避坑**：1~3 条值得留存的技术事实
- **交接去向**：下一任务 ID
```

---

## Session #0 — 2026-12-04（需求对齐、环境探测与工作区初始化）
- **完成任务**：3 轮需求访谈、工具链与 DSH Desktop (`<DSH_INSTALL_DIR>`, `v0.2.2-rc.5`) 只读脱敏探测、架构蓝图定稿、独立工作区初始化。
- **核心产出**：
  - `AGENTS.md`（自动加载工作区规则与无缝交接协议）
  - `.agents/skills/agentmesh-handoff/SKILL.md`（阶段交接与上下文续接 SOP）
  - `docs/ARCHITECTURE_PLAN.md`（完整架构蓝图与 `P0-1`~`P3-3` 任务拆解）
  - `docs/PROGRESS.md`（实时状态与交接检查点）
  - `docs/SESSION_LOG.md`（本文件）
- **关键结论/避坑**：
  - 目标环境使用 DSH Desktop（`<DSH_INSTALL_DIR>`），配套支持 `dsh-connect-workbuddy`（反代 WorkBuddy）与 `dsh-whale-widget`（`.dshw-usage.json`）。
  - 基础工具链 Node `v24.x`、Bun `1.4.x`、Git `2.55+` 就绪；Phase 2 再处理 Rust/Tauri 桌面壳打包。
  - 直接用系统 node 跑 `~/.dsh/profiles/node_modules/@deepseek-ai/dsh/lib/bin.js` 存在 symlink 解析报错，需在 `P0-2` 查清 `<DSH_INSTALL_DIR>` 正确运行入口。
- **交接去向**：`P0-1`（初始化 TypeScript Monorepo 骨架与 `packages/shared`）。


## Session #1 — 2026-12-04（Phase 0: `P0-1` Monorepo 基建与 `P0-2` DSH 只读技术验证）
- **完成任务**：`P0-1`, `P0-2`
- **关键提交**：
  - `27afc83 feat(P0-1): initialize TypeScript monorepo and @agentmesh/shared schemas`
  - `832d225 docs(P0-2): document verified DSH 0.2.2-rc.5 Cordis APIs and ACP/Headless CLI`
- **核心产出**：
  - 根工作区配置：`package.json`、`tsconfig.base.json`、`vitest.config.ts`、`bun.lock`
  - `packages/shared/`：核心 Zod Schema（Quota/Workspace/Rules/Plan/Worker/Bridge/10 MCP Tools）、DAG 环检测与拓扑排序、Windows 敏感路径守卫及 16 项 Vitest 单测
  - `docs/DSH_INTEGRATION_NOTES.md`：DSH `0.2.2-rc.5` Cordis 服务签名、零凭据额度读取路线、ACP vs Headless 兜底通道与 `P0-3` 挂载回滚规范
- **关键结论/避坑**：
  - 官方 CLI 入口为 `<DSH_INSTALL_DIR>\resources\runtime\cli\bin\dsh.cmd`（实测 `--version`/`--help` 通过）。
  - Bridge 应直接走 `ctx.agents.create/resume` + `agent.model.select`，避开会覆写桌面默认模型的 `sessionController.selectModel`；可选服务（`deepseekAccount`、`webServer`）必须用 `ctx.get()` 获取而非静态 `inject`。
  - `dsh --profile acp` 保留登录凭据且支持动态切模型，优先作兜底通道；`dsh --profile headless` 默认禁用 `credentials`/`deepseek-account`。
- **交接去向**：`P0-3`（开发并挂载验证 `packages/dsh-bridge-plugin` 最小原型）。


## Session #2 — 2026-12-04（Phase 0 收官：`P0-3` DSH Bridge 插件与 `P0-4` ACP/Headless 兜底验证）
- **完成任务**：`P0-3`, `P0-4`（Phase 0 全部完成）
- **关键提交**：
  - `97afee8 feat(P0-3): implement and live-verify @agentmesh/dsh-bridge-plugin`
  - `52ff8a2 feat(P0-4): implement @agentmesh/adapter-dsh with Bridge->ACP/Headless fallback and smoke verification`
- **核心产出**：
  - `packages/dsh-bridge-plugin/`：零运行时依赖 Cordis Bridge 插件（127.0.0.1 + 随机 Bearer Token + 敏感路径守卫 + 全套任务/模型/额度/Trace/取消接口）与实机验收脚本 `scripts/verify-live.mjs`
  - `packages/adapter-dsh/`：`DshWorkerAdapter`、`DshBridgeClient`、`DshAcpClient`、`runDshHeadlessJson`、`resolveDshCliSpawn` 与实机降级验收脚本 `scripts/smoke-fallback.mjs`
- **关键结论/避坑**：
  - Bridge 零运行时 `dependencies` 使 `dsh plugin --profile desktop add link:...` 2.7s 无错挂载；实机跑通 26 模型发现、DeepSeek 官方账号与 WorkBuddy 真实额度、以及同 `sessionId` 多轮追问，桌面默认模型零污染。
  - `agent.cancel({ kind: 'user' })` 需传对象而非字符串；ACP 协议方法名为 snake_case（`session/set_config_option`、`session/request_permission`）；直接以 `ELECTRON_RUN_AS_NODE=1` 拉起 `DeepSeek Harness.exe` 避免 Windows `cmd.exe` 孤儿进程。
- **交接去向**：`P1-1`（完善 `packages/adapter-dsh` 四路额度探测器并进入 Phase 1）。


## Session #3 — 2026-12-04（Phase 1: `P1-1` 四路额度探测器与 `P1-2` Core Daemon 存储/工作区/Worktree 引擎）
- **完成任务**：`P1-1`, `P1-2`
- **关键提交**：
  - `aeb2682 feat(P1-1): implement 4-source DSH quota aggregator and privacy guards`
  - `d28af54 feat(P1-2): implement core-daemon SQLite store, workspace manager, and Git Worktree engine`
- **核心产出**：
  - `packages/adapter-dsh/src/{quota-guard,quota-probes,quota-aggregator}.ts`、`scripts/verify-quotas-live.mjs`、`tests/quota-aggregator.test.ts`；同步修正 `packages/dsh-bridge-plugin/src/quotas.ts` 渠道解耦
  - `packages/core-daemon/src/storage/sqlite-store.ts`（Node 24 `node:sqlite` 9 表状态库 + `createLocalBudgetProvider()`）
  - `packages/core-daemon/src/workspace/{git-exec,workspace-manager,worktree-manager}.ts` 及 `tests/{sqlite-store,workspace-and-worktree}.test.ts`
- **关键结论/避坑**：
  - `.dshw-usage.json` 币种存于 `accounting.books.<active>.currency`；`cordis.patch.yml` 内含 WorkBuddy 夜间折扣时段（如 `glm-5.2` `23:00-7:50` 0.5x），实机脱敏联调一次聚合 4 路 49 条快照且零凭据触碰。
  - Node 24 内置 `node:sqlite` 开箱即用；Windows 下 `probeGitRepo()` 先查直属 `.git` 再并发检测避免非 Git 目录开销，`git merge --squash` 冲突回滚需 `git reset --merge` + 清理 `.git/SQUASH_MSG`。
- **交接去向**：`P1-3`（实现能力画像与硬规则路由引擎、DAG 拓扑调度器、审批闸门与本地 HTTP/WS API）。


## Session #4 — 2026-12-04（Phase 1: `P1-3` 路由硬规则引擎、DAG 调度器、审批闸门与 HTTP/WS API）
- **完成任务**：`P1-3`（到达 `★ 建议交接点`）
- **关键提交**：`4dddb5c feat(P1-3): implement routing rule engine, DAG orchestrator, approval gate, and HTTP/WS server`
- **核心产出**：
  - `packages/core-daemon/src/routing/rule-engine.ts`（能力画像叠加 + 5 类硬规则与预算/可用性不可绕过校验 + 降级链解析）
  - `packages/core-daemon/src/orchestrator/{events,worker-registry,dag-orchestrator}.ts`（事件总线、Worker 注册表、DAG 拓扑调度器、审批闸门、返工唤醒、预算熔断与失败降级）
  - `packages/core-daemon/src/server/{security,daemon-server}.ts`（`127.0.0.1:47821` + Bearer Token + Host/Origin/Tauri 防护 + REST API 与 `/ws` 实时推送）
  - `packages/core-daemon/tests/{rule-engine,dag-and-server}.test.ts`（45/45 全工作区测试通过）
- **关键结论/避坑**：
  - 取消运行中任务时须经 `ActiveTaskRun.donePromise` 等待 `git worktree remove` 与串行锁收尾，彻底消除 Windows 临时目录 `EBUSY` 竞态。
  - `/ws` 握手成功瞬间即发送 `hello` 帧，客户端需在 `open` 前挂载 `message` 监听或使用 `?sinceSeq=` 增量补发。
- **交接去向**：`P1-4`（实现 `packages/mcp-server` 10 个标准 MCP 工具 + `packages/agy-plugin` 并完成端到端闭环）。


## Session #5 — 2026-12-05（Phase 1 收官：`P1-4` 标准 MCP Server 与 Antigravity 插件及实机端到端闭环）
- **完成任务**：`P1-4`（Phase 1 全部完成）
- **关键提交**：`f70e32e feat(P1-4): implement @agentmesh/mcp-server (10 tools) and @agentmesh/agy-plugin`
- **核心产出**：
  - `packages/core-daemon/src/{bootstrap,cli}.ts`（默认装配 `DshWorkerAdapter` + `createLocalBudgetProvider()` 的 CLI 启动入口）
  - `packages/mcp-server/src/{daemon-client,mcp-server,http-transport,cli}.ts` 与 `tests/mcp-server.test.ts`（10 个标准 MCP 工具、Stdio + Streamable HTTP 双传输、自动拉起本地 Daemon、47/47 测试全绿）
  - `packages/mcp-server/scripts/verify-e2e-live.mjs`（本机实机脱敏端到端验收通过：10 工具 + DSH 49 模型额度 + 2 并行 Git Worktree 任务 + 1 次同会话返工 + Trace + 双分支 Squash 合并）
  - `packages/agy-plugin/`（`plugin.json`、`mcp_config.json`、`skills/agentmesh-orchestrator/SKILL.md`、`rules/AGENTS.md`、`scripts/install-agy-plugin.mjs`），已安装至 `%USERPROFILE%\.gemini\config\plugins\agentmesh` 并被 Antigravity 实时识别
- **关键结论/避坑**：
  - Antigravity 自动按 `<pluginName>_<serverKey>` 命名插件内 MCP Server，使用 `"mcp"` 作为键名可呈现清爽的 `agentmesh_mcp`。
  - Streamable HTTP 需按 `mcp-session-id` 管理 Session 生命周期并在未带 sessionId 时校验 `isInitializeRequest`，Stdio 模式严禁向 `stdout` 输出诊断日志。
- **交接去向**：`P2-1`（进入 Phase 2，构建 `apps/desktop` React + Vite 监控面板）。


## Session #6 — 2026-12-05（Phase 2: `P2-1` `apps/desktop` 监控面板与 Daemon 静态托管）
- **完成任务**：`P2-1`
- **关键提交**：`55984f4 feat(P2-1): build @agentmesh/desktop monitoring dashboard and daemon UI hosting`
- **核心产出**：
  - `packages/core-daemon/src/{server/daemon-server,storage/sqlite-store,bootstrap,cli,orchestrator/events}.ts`（新增安全静态 SPA 托管、`GET /api/usage/report`、`GET /api/plans/:planId/detail`、`GET /api/worktrees` 与 `budgets.updated` 推送）
  - `apps/desktop/`（React 19 + Vite 6 + Tailwind CSS v4 + Lucide 监控面板：四路额度总览、能力画像/5 类路由硬规则/预算配置、工作区白名单/父目录扫描/活跃 Worktree 合并、待审计划节点级改模审批、交互式 SVG DAG 拓扑图、同会话返工与 Diff 审查、WebSocket 实时执行日志流、日消耗趋势与模型明细报表）
  - `apps/desktop/tests/desktop-utils.test.ts` 与 `packages/core-daemon/tests/dag-and-server.test.ts`（全工作区 7 包构建/类型检查通过，54/54 Vitest 用例全绿；真实浏览器 E2E 完整走通 5 大验证链路，0 控制台错误）
- **关键结论/避坑**：
  - `packages/shared` 含 `node:path`，前端严格采用 `import type` 零 Node 内置依赖打包，已预留 `window.__TAURI_INTERNALS__.invoke('get_daemon_runtime')` 供 `P2-2` 无缝对接。
  - 已探测本机已安装 `rustc 1.100.1`、`cargo 1.100.1` 与 `Visual Studio Community 2022` MSVC 构建工具，`P2-2` 无环境阻塞。
- **交接去向**：`P2-2`（初始化 `apps/desktop/src-tauri` 集成 Tauri v2 桌面壳、Windows 系统托盘、审批 Toast 通知与 Daemon 生命周期托管）。


## Session #7 — 2026-12-05（Phase 2 收官：`P2-2` Tauri v2 Windows 桌面托盘端、审批通知与 Daemon 托管）
- **完成任务**：`P2-2`（Phase 2 全部完成）
- **关键提交**：`388dc28 feat(P2-2): integrate Tauri v2 Windows desktop shell, tray, notifications, and daemon lifecycle`
- **核心产出**：
  - `packages/core-daemon/src/{server/daemon-server,cli}.ts`（新增受 Bearer 鉴权的 `POST /api/system/shutdown`、`--exit-on-stdin-close`、Windows `EPIPE` 管道防护与 `EACCES` 端口回退）
  - `apps/desktop/src-tauri/`（Tauri v2 工程、`src/daemon.rs` 无黑窗 Daemon 生命周期托管与零外部 TLS 依赖回环 HTTP 客户端、`src/tray.rs` Windows 系统托盘双向同步、`src/lib.rs` 单实例/开机自启/关闭最小化到托盘/原生 Windows Toast 审批通知与全套品牌图标）
  - `apps/desktop/src/{lib/tauri-bridge,lib/connection,context/DaemonContext,App,components/AppShell}.ts(x)` 与 `apps/desktop/tests/tauri-bridge.test.ts`（前后端桥接与 58/58 Vitest + 2/2 Rust 测试全绿）
  - 构建产出：`apps/desktop/src-tauri/target/release/agentmesh-desktop.exe`（10.62 MiB）与 `AgentMesh_0.1.0_x64-setup.exe`（2.38 MiB），实机 E2E 跑通自动拉起 Daemon、WebView2 自动鉴权连流、关闭最小化到托盘、单实例拦截与退出零孤儿回收
- **关键结论/避坑**：
  - Windows 下父进程结束断开匿名管道时，Node 子进程写 `stderr` 会触发未捕获 `EPIPE`，须对 `stdin`/`stderr`/`stdout` 挂 `error` 监听并安全写日志，且 `server.close()` 需配合 `closeIdleConnections()` 及时释放 keep-alive 连接。
  - Daemon 生命周期采用 `lifecycle_lock` 串行保护以防止启动预热与前端 `get_daemon_runtime` 竞态重复拉起进程；重启事件不广播 Bearer Token，由前端单独经 IPC 拉取。
- **交接去向**：`P3-1`（进入 Phase 3，实现通用 `AcpWorkerAdapter`）。


## Session #8 — 2026-12-05（Phase 3: `P3-1` 通用 `AcpWorkerAdapter` 与声明式外部 Worker 注册）
- **完成任务**：`P3-1`
- **关键提交**：`67f59b1 feat(P3-1): implement generic @agentmesh/adapter-acp and declarative worker registration`
- **核心产出**：
  - `packages/adapter-acp/`（`types.ts`、`acp-client.ts`、`acp-worker-adapter.ts`、`config-loader.ts`、`tests/fixtures/mock-acp-server.mjs`、`tests/acp-adapter.test.ts`、`scripts/verify-dsh-acp-live.mjs`）
  - `packages/core-daemon/src/{bootstrap,cli}.ts` 与 `packages/core-daemon/tests/acp-worker-integration.test.ts`（接入 `acpWorkers` 编程式与 `--workers-config` / `~/.agentmesh/workers.json` 声明式加载 + SQLite 本地预算联动）
- **关键结论/避坑**：
  - 通用 `AcpClient` 需同时支持 `configOptions`+`session/set_config_option` 与 `models.availableModels`+`session/set_model` 双模模型接口、支持 `session/resume` → `-32601` 自动回退 `session/load`，并归一化匹配连字符与下划线权限选项。
  - 全仓库 8 个包 15 个测试文件 **64/64 Vitest 用例**全绿，且实机对接本机真实 `dsh --profile acp` 一次跑通探活、5 模型发现与两轮同会话追问闭环。
- **交接去向**：`P3-2`（实现常见编码副 Agent 适配器：Claude Code / Codex CLI / OpenCode，并在同一 DAG 中跑通异构双副 Agent 并行与 Worktree 合并）。


## Session #9 — 2026-12-05（Phase 3 收官：`P3-2` 常见编码副 Agent 适配器与 `P3-3` 主/副角色互换）
- **完成任务**：`P3-2`, `P3-3`（Phase 3 及全项目 `P0-1`~`P3-3` 全部完成）
- **关键提交**：
  - `399b665 feat(P3-2): implement @agentmesh/adapter-cli for Claude Code, Codex CLI, and OpenCode`
  - `d8dd64b feat(P3-3): implement AntigravityWorkerAdapter and external Master Agent MCP role-reversal guide & verification`
- **核心产出**：
  - `packages/adapter-cli/`（`ClaudeCodeWorkerAdapter`、`CodexWorkerAdapter`、`OpenCodeWorkerAdapter` CLI/ACP 双通道、`AntigravityWorkerAdapter` `agy` CLI/ACP 双通道、`process-utils.ts` Windows 零 `DEP0190` 进程封装、`config-loader.ts` 与 9 项单元/实机测试）
  - `packages/core-daemon/src/{bootstrap,storage/sqlite-store}.ts` & `packages/core-daemon/tests/multi-agent-dag-integration.test.ts`（接入 `cliWorkers`、修复无全局策略时按 `workerId` 独立统计预算，跑通 DSH + Claude Code + Codex + OpenCode 4 副 Agent 并行 DAG 与无冲突 Worktree 合并）
  - `docs/EXTERNAL_MASTER_MCP_GUIDE.md`、`README.md`、`packages/mcp-server/tests/role-reversal.test.ts`、`packages/mcp-server/scripts/verify-external-master-live.mjs`（外部主 Agent 经 Stdio + Streamable HTTP MCP 反向编排 `AntigravityWorkerAdapter` + `CodexWorkerAdapter`，并在隔离 `CODEX_HOME` 下实测本机 `codex-cli 0.172.0` `codex mcp add/list`）
- **关键结论/避坑**：
  - Windows 下 `.cmd` 包装器通过 `cmd.exe /d /s /c "<quoted>"` + `shell: false` + `windowsVerbatimArguments: true` 与 `stdin` 传 Prompt，彻底避免 Node 24 `DEP0190` 警告与参数转义问题。
  - 全仓库 9 个包构建与类型检查零警告通过，18 个测试文件 **75/75 Vitest 用例** + 实机外部 MCP 角色互换脚本 5/5 步 + **2/2 Rust 单元测试**全绿。
- **交接去向**：全部规划阶段（Phase 0 ~ Phase 3）已收官，后续按需规划桌面端发版打包或 Phase 4 扩展需求。


## Session #10 — 2026-12-06（Phase 4 收官：`apps/desktop` Obsidian-Graphite UI/UX 深度重构 `U1`~`U5` 与浏览器视觉自检）
- **完成任务**：`U1`, `U2`, `U3`, `U4`, `U5` + 内置浏览器逐页视觉 QA 修复 + 全仓库与 Rust 回归验收
- **关键提交**：`757705a` (`U1`), `05e4c06` (`U2`), `12a7e3e` (`U3`), `f268d3a` (`U4`), `4474664` (`U5`), `5408a3b` (Browser QA polish)
- **核心产出**：`design-system/agentmesh/{MASTER.md,tokens.css,tokens.json,preview.html,pages/{tasks,quotas}.md}`、`apps/desktop/src/components/ui/{Dialog,StatusBadge,ConfirmButton,EmptyState}.tsx` 及全部 4 页面、5 核心组件、`index.css`、`format.ts` 零重依赖重构
- **关键结论/避坑**：Tailwind CSS v4 中自定义组件类必须包裹在 `@layer components` 内，否则会压过 `w-auto`/`lg:hidden` 等工具类；全仓 9 包 `typecheck` + `build` + **75/75 Vitest** + **2/2 Rust** 测试全绿，CSS 体积缩减 27.5% 至 `45.19 kB`
- **交接去向**：Phase 4 已收官，后续按需执行 `bun run desktop:build` 重新打包 Windows 安装包。
