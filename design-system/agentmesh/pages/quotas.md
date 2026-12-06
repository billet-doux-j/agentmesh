# Quotas Page Overrides (`QuotasPage` / `UsageReportPanel`)

> **PROJECT:** AgentMesh
> **Page Type:** Multi-Channel Quota Telemetry & Model Routing Matrix
> **Overrides:** Extends [`../MASTER.md`](../MASTER.md) for 4-channel quota cards, local budget bullet bars, and lightweight SVG trend visualizations.

---

## 1. Visual Hierarchy Priority (Top → Bottom)

1. **KPI Overview Strip (4-Up Compact Grid):** 在线副 Agent 节点（带可辨识的 Worker 传输状态胶囊）、规则放行候选模型（放行/屏蔽比例微型横向堆叠条）、今日累计消耗（附预算占比微条）、本月累计消耗（附预算占比微条）。数值统一 `22px`–`24px font-mono tabular-nums`。
2. **4-Channel Quota Cards (`渠道实时余量与倍率`):**
   - 强化状态边界：正常（`ok`）保持安静的默认 1px 边框；**异常态一眼可辨**——`throttled`（限流）呈现琥珀左边框 + 警告图标胶囊、`exhausted`（已耗尽）呈现赤红左边框 + 警示背景微染、`offline`（离线）呈现中性灰降噪态 + 断连图标。
   - 清晰三层信息骨架：
     - Header：渠道显示名 + `workerId / providerId` + 双编码状态胶囊（图标+文字）；
     - Hero Metric：大号等宽余量值（按状态动态着语义色：耗尽为红、限流为琥珀、正常为亮白/绿，不再无脑全绿！）+ 倍率徽章（如 `0.33x` / `1x`）+ 可用模型占比迷你进度条；
     - Footer：重置窗口 / 数据源 + 相对刷新时间（缓存偏旧时自动标注琥珀警告）。
3. **Local Budget Bullet Bars (`本地日 / 月预算进度条`) + SVG Trend Preview:**
   - 借鉴 `ui-ux-pro-max` Bullet Chart 规范：在进度条上叠加 `70%`（警戒线）与 `90%`（红线）刻度标记，配文字百分比与状态语义（正常 / 接近上限 / 触发红线），不依赖纯颜色区分。
   - 在 `UsageReportPanel` 中升级自绘轻量 SVG 趋势图：支持柱状/折线面积双层精密视图（含横向低对比网格线、Y 轴刻度参考线、键盘可聚焦数据点、无悬停时默认显示峰值/均值摘要），保留下方分模型消耗明细表作为无障碍数据等价视图。
4. **Filterable Model Matrix (`模型候选矩阵与规则过滤结果`):**
   - 将「模拟任务类型」做成清晰的高亮仿真条，实时反馈当前生效的硬规则数量与被屏蔽模型数；
   - 表格表头采用 sticky + 紧凑行高，质量评分（Q1–Q5）配数字标签 + 精密刻度条，能力标签集合超过 4 个时提供可点击的 `+N` 展开控件（替代静态不可交互文本）。
