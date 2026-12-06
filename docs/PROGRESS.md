# AgentMesh 项目进度与交接检查点（Single Source of Truth）

> **给新对话 Agent 的第一条指令**：每次开启新对话，请先完整阅读本文件，再按需查阅 [`docs/ARCHITECTURE_PLAN.md`](./ARCHITECTURE_PLAN.md)、[`docs/EXTERNAL_MASTER_MCP_GUIDE.md`](./EXTERNAL_MASTER_MCP_GUIDE.md)、[`docs/DSH_INTEGRATION_NOTES.md`](./DSH_INTEGRATION_NOTES.md) 与 [`design-system/agentmesh/MASTER.md`](../design-system/agentmesh/MASTER.md)。历史会话细节在 [`docs/SESSION_LOG.md`](./SESSION_LOG.md)，仅在需要追溯旧细节时再读。

---

## 1. 当前状态总览

| 字段 | 当前值 |
| :--- | :--- |
| **Current Phase** | `Phase 4 已收官 — Desktop 控制中心 Obsidian-Graphite UI/UX 深度重构完成` |
| **Next Task ID** | `NONE`（Phase 0~3 主线及 Phase 4 Desktop UI/UX 重构 `U1`~`U5` 全部交付并回归通过） |
| **Overall Status** | `COMPLETED` |
| **Last Updated** | `2026-12-06` |
| **Last Git Commit** | `5408a3b fix(desktop): wrap component primitives in Tailwind v4 @layer, auto-fit DAG canvas, and align chart ticks` |
| **Active Blockers** | 无 |

---

## 2. 最新交接快照（Latest Handoff Snapshot）

### 本轮已完成（Phase 4：`U1`~`U5` + 内置浏览器逐页视觉自检修复 + 全仓回归全绿）
- **设计系统与令牌持久化**（`757705a` / `U1`）：基于 `ui-ux-pro-max`（Dials `Variance 5 / Motion 3 / Density 8`）建立并持久化 [`design-system/agentmesh/`](../design-system/agentmesh/MASTER.md)（`MASTER.md`、`tokens.css`、`tokens.json`、`preview.html`、`pages/{tasks,quotas}.md`）；在 `apps/desktop/src/index.css` 落地 Obsidian-Graphite 五阶炭黑表面令牌（全部前景/状态色 WCAG 2.1 AA ≥ 5.25:1）与轻量无障碍原语 `src/components/ui/{Dialog,StatusBadge,ConfirmButton,EmptyState}.tsx`，零新增重依赖。
- **全局壳体与桌面效率**（`05e4c06` / `U2`）：重构 `AppShell`（244px 侧边栏 + 48px 单行顶栏 + 可折叠 Tauri 托盘控制 + 二次确认退出）、`App`（全局快捷键 `1`~`4`/`R`/`?` + IME 守卫）、`ConnectionModal`（接入 Focus Trap/Esc `Dialog` 与内联回环地址校验）及 `DaemonContext`（错误 Toast 持久保留至手动关闭）。
- **任务中心、DAG 与实时日志**（`12a7e3e` / `U3`）：`TasksPage` 待审批卡片升级琥珀聚光灯、覆写 Dirty 标记/重置与防误触内联拒绝抽屉，中止计划接入 `ConfirmDialog`；`DagGraph` 升级点阵画布、自适应缩放工具栏、图标+文字双编码与选中节点上下游高亮；`LiveLogPanel` 升级 4 列等宽对齐、错误左轨与手动上滚「滚动锁定 + N 条新日志」跳转。
- **四路额度总览与 SVG 趋势报表**（`f268d3a` / `U4`）：`QuotasPage` 四路渠道按 `ok`/`throttled`/`exhausted`/`offline` 强视觉分化，本地预算升级带 70%/90% 刻度线的 Bullet Progress Bar，模型矩阵新增可点击 `+N` 能力标签展开；`UsageReportPanel` 升级真 SVG 柱状+趋势折线组合图（含 Y 轴基准线、峰值/日均默认摘要、防碰撞 X 轴刻度与键盘聚焦）。
- **配置表单、视觉自检与打磨**（`4474664` / `U5` + `5408a3b`）：`RulesPage` 与 `WorkspacesPage` 全部危险操作接入 `InlineConfirmButton`、全部弹窗统一接入无障碍 `Dialog`、工作区页通过渐进披露弹窗将活跃 Worktree 与工作区表提至首屏；内置浏览器实测 4 大页面、弹窗、快捷键与 `768px` 窄窗宽零报错无横向溢出，并修复 Tailwind v4 `@layer components` 级联覆盖、`DagGraph` 中文宽度截断与默认自适应缩放、`LiveLogPanel` 高度对齐及 X 轴末位刻度间距。
- **全仓库最终验收全绿**：
  - 全仓库 9 个包 `bun run typecheck && bun run build && bun run test` 零警告全绿（18 个测试文件，**75/75 Vitest 用例**；`apps/desktop` 生产 CSS 产物体积缩减 27.5% 至 `45.19 kB` / gzip `9.26 kB`）；
  - `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml` **2/2 Rust 单元测试**全绿；后端核心与 Tauri 契约零改动。

### 新验证的关键事实与踩坑备忘
1. **Tailwind CSS v4 `@layer components` 级联规则**：在 Tailwind v4（`@import "tailwindcss"`）中，未包裹 `@layer components` 的自定义类（如 `.am-input { width: 100% }`、`.am-btn { display: inline-flex }`）会压过 `@layer utilities` 中的 `w-auto`、`w-44`、`lg:hidden`；将全部 `.am-*` 原语收入 `@layer components` 可确保工具类按预期覆盖。
2. **本机 Windows 端口保留区**：本地测试 Vite 预览与 Mock 服务时 `47825`~`48715` 区间受 Hyper-V/WSL 动态端口保留占用，Vite 会自动递增至可用回环端口（如 `48716`）。

### 未完成 / 未提交说明
- 工作区干净，临时浏览器 QA 模拟服务与 Vite 预览进程均已回收，无残留文件或后台进程。

### 下一对话建议起点（Optional Next Steps）
1. **重新打包 Windows 安装包**：执行 `bun run desktop:build` 将本次 Obsidian-Graphite 新版控制台打入 Tauri v2 正式安装包。
2. **可视化 Worker 配置页**：在 `apps/desktop` 新增 `~/.agentmesh/workers.json` 声明式 CLI/ACP 副 Agent 管理页。
3. **真机编排体验**：按 `docs/EXTERNAL_MASTER_MCP_GUIDE.md` 联调本机 `dsh` / `codex-cli` 端到端体验新版审批聚光灯与点阵 DAG。

---

## 3. 全阶段任务清单（Master Checklist）

图例：`[ ]` 待开始 ｜ `[/]` 进行中 ｜ `[x]` 已完成并验收 ｜ `[!]` 阻塞

### Phase 0：DSH 技术验证（Spike）与 Monorepo 基建
- [x] **`P0-1`** 初始化 TypeScript Monorepo 骨架与 `packages/shared` 核心协议 Schema
- [x] **`P0-2`** 只读调查 DSH `0.2.2-rc.5` Cordis 服务导出与 Headless/ACP 启动方式 → `docs/DSH_INTEGRATION_NOTES.md`
- [x] **`P0-3`** 开发并验证 `packages/dsh-bridge-plugin` 最小原型（备份 DSH 配置 + 跑通模型/额度/单任务/同会话追问）
- [x] **`P0-4`** 验证 DSH Headless/ACP 兜底通道与降级切换 smoke test *(★ Phase 0 交接点)*

### Phase 1：编排中枢 + DSH Adapter + Antigravity 插件
- [x] **`P1-1`** 实现 `packages/adapter-dsh` 完整版与四路额度探测器（DSH 账号 / DeepSeek API / WorkBuddy / 本地预算）
- [x] **`P1-2`** 实现 `packages/core-daemon` SQLite 存储、工作区白名单/扫描与 Git Worktree 并行隔离引擎
- [x] **`P1-3`** 实现能力画像 + 硬规则路由引擎、DAG 拓扑调度器、审批闸门（manual/auto）与 HTTP/WS API *(★ 建议交接点)*
- [x] **`P1-4`** 实现 `packages/mcp-server`（10 个标准 MCP 工具）与 `packages/agy-plugin` 并跑通 Antigravity → DSH 端到端闭环 *(★ Phase 1 交接点)*

### Phase 2：Windows 监控面板与 Tauri v2 桌面托盘端
- [x] **`P2-1`** 构建 `apps/desktop` React + Vite 监控面板（额度总览、能力与规则配置、工作区、DAG 审批与实时日志）
- [x] **`P2-2`** 集成 Tauri v2 桌面壳、Windows 系统托盘、审批通知与 Daemon 托管 *(★ Phase 2 交接点)*

### Phase 3：多 Agent 生态扩展与主/副角色互换
- [x] **`P3-1`** 实现通用 `AcpWorkerAdapter`
- [x] **`P3-2`** 实现常见编码副 Agent 适配器（Claude Code / Codex CLI / OpenCode）
- [x] **`P3-3`** 实现主/副角色互换（`AntigravityWorkerAdapter` + 外部主 Agent MCP 接入文档与实测） *(★ Phase 3 收官)*

### Phase 4：Desktop 控制中心 UI/UX 深度重构（Obsidian-Graphite 精密控制台）
- [x] **`U1`** 建立 Obsidian-Graphite 语义令牌（`index.css` / `format.ts`）与轻量无障碍原语（`Dialog` / `StatusBadge` / `ConfirmButton` / `EmptyState`）
- [x] **`U2`** 重构 `AppShell`、`App` 与 `ConnectionModal`（精简壳体、全局快捷键、错误 Toast 持久与连接表单校验）
- [x] **`U3`** 重构 `TasksPage`、`DagGraph` 与 `LiveLogPanel`（点阵自适应 DAG、审批聚光灯与覆写 Dirty 标、等宽日志滚动锁）
- [x] **`U4`** 重构 `QuotasPage` 与 `UsageReportPanel`（四路异常高辨识、预算 Bullet 标尺与真 SVG 趋势图）
- [x] **`U5`** 重构 `RulesPage` 与 `WorkspacesPage`（渐进披露表单、显式标签校验、危险操作二次确认、视觉自检与全仓回归） *(★ Phase 4 收官)*

---

## 4. 外部配置改动与回滚参考

> 凡改动工作区之外的文件（如 `%USERPROFILE%\.dsh\profiles\desktop\` 或 `%USERPROFILE%\.gemini\config\`），均应在修改前创建带时间戳备份并保留一键回滚命令。

- **挂载 `@agentmesh/dsh-bridge-plugin` 至 DSH Desktop profile**
  - **修改目标**：`%USERPROFILE%\.dsh\profiles\desktop\package.json`（及 `cordis.patch.yml` / 插件软链）
  - **推荐备份目录**：`%USERPROFILE%\.dsh\profiles\desktop\.agentmesh-backups\<timestamp>\`
  - **一键回滚命令**：
    ```powershell
    & "<DSH_INSTALL_DIR>\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop remove @agentmesh/dsh-bridge-plugin
    ```
- **安装 Antigravity 插件 `agentmesh`**
  - **修改目标**：`%USERPROFILE%\.gemini\config\plugins\agentmesh\`（不修改 `config.json` 或其他已有插件；覆盖或卸载时自动备份至 `%USERPROFILE%\.gemini\config\plugins\.agentmesh-backups\`）
  - **一键回滚命令**：
    ```powershell
    node packages/agy-plugin/scripts/install-agy-plugin.mjs --uninstall
    ```
