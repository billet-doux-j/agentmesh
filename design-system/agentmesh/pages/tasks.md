# Tasks Page Overrides (`TasksPage` / `DagGraph` / `LiveLogPanel`)

> **PROJECT:** AgentMesh
> **Page Type:** Real-Time Orchestration, Approval Gate & DAG Console
> **Overrides:** Extends [`../MASTER.md`](../MASTER.md) for high-stakes approval workflows, interactive DAG topology, and streaming telemetry logs.

---

## 1. Visual Hierarchy Priority (Top → Bottom)

1. **Tier 1 (Highest Priority — Approval Spotlight):** 当存在 `pending_approval` 计划时，审批队列置于首屏最顶部，采用专属 **Amber Accent Left Rail (`3px solid #F59E0B`) + `--shadow-approval-glow`** 视觉聚光灯；支持一键展开/折叠节点、清晰标识「已覆盖/已修改」字段徽章（Dirty State Badge），将「拒绝计划」与「批准并执行」空间分离并配明确防误触确认动线（如拒绝原因内联展开，批准前展示覆盖摘要数量）。
2. **Tier 2 (Primary Workspace — Master/Detail Split):** 左侧计划列表（`xl:col-span-4`，带紧凑进度微条与状态图标双编码）+ 右侧选中计划的 **DAG 拓扑画布** 与 **节点检验器（Node Inspector）**（`xl:col-span-8`）。
3. **Tier 3 (Telemetry Deck):** 底部实时 WebSocket 日志流（`LiveLogPanel`）与消耗趋势报表（`UsageReportPanel`）并排展示，支持独立过滤与高度平衡。

## 2. DAG Topology Canvas (`DagGraph`) Overrides

- **Canvas Surface:** `--dag-canvas-bg` (`#070709`) 叠加低对比 `16px × 16px` 精密点阵网格（`--dag-grid-dot`），塑造工程蓝图感。
- **Zoom & Fit Toolbar:** 内置轻量纯 React/SVG 控制条：`缩小 (-)` / `缩放比例 %` / `放大 (+)` / `自适应重置 (Fit)`，支持鼠标滚轮（Ctrl+Wheel）或按钮操作，**同时提供无障碍节点键盘导航（Tab / 方向键切换节点）**。
- **Node Card Design (Dual-Coded):**
  - 统一使用令牌颜色（零硬编码蓝灰 Hex）；
  - 左侧 3px 状态色条 + 右上角 **SVG 状态图标 + 中文状态标签双编码**（待审时钟、执行中脉冲环、待验收审阅标、完成勾、失败叉）；
  - 清晰四元信息排布：Row 1 `nodeId` + `taskType` 徽章；Row 2 节点标题；Row 3 模型标识 + Token/费用右对齐（`tabular-nums`）；
  - 选中节点高亮外环（`--color-info`）且**关联上下游依赖连线同步高亮、非关联节点/连线轻微降噪（opacity 0.45）**，依赖流向一目了然。
- **Edges:** 贝塞尔曲线配精细箭头；`running` 入边使用克制流动虚线动画（`prefers-reduced-motion` 下自动静置为实虚线）；`completed` 边使用柔和翡翠绿，`failed` 边使用警示红。

## 3. Live WebSocket Log Stream (`LiveLogPanel`) Overrides

- **Toolbar:** 清晰分为「连接状态胶囊（LIVE/已暂停/重连中 + 事件计数）」与「筛选控制组（搜索框 + 分类 Segmented Pills + 仅当前计划开关 + 滚动锁定开关 + 暂停/清空）」。
- **Scroll-Lock Intelligence:** 当用户手动向上滚动查看历史日志时，自动提示/切换为「滚动已锁定（有 N 条新日志 · 点击跳至最新）」，避免日志刷屏打断排查。
- **Row Readability:** 固定宽度列对齐（`#seq` 右对齐 4ch · `HH:MM:SS` 等宽 8ch · 级别/类型色条 + 紧凑单行标签 · 主摘要 + 折行详情），错误类事件使用左侧 2px 红色标识条 + 微红底色，确保高密度下零视觉疲劳。
