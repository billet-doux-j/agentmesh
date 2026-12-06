# AgentMesh — Design System Master Specification

> **LOGIC:** When building or refactoring any page in `apps/desktop/src/`, first check `design-system/agentmesh/pages/[page-name].md`.
> If a page override exists, its rules **override** this Master file. Otherwise, follow the global rules below strictly.

---

**Project:** AgentMesh Windows Control Center (`apps/desktop`)
**Generated & Calibrated:** 2026-12-06
**Baseline Style Intelligence (`ui-ux-pro-max`):** Minimalism & Swiss Style + Dark Mode (OLED) + Data-Dense Dashboard (`API Developer Portal` / `Developer Tool / IDE`)
**Visual Aesthetic Target:** Linear / Raycast / Vercel Precision Console — Obsidian-Graphite multi-layer surfaces, architectural 1px hairline borders, desaturated high-contrast semantic status tokens, crisp `tabular-nums` data typography, zero bloated glassmorphism.
**Design Dials:** Variance `5/10` (Balanced / Modern) · Motion `3/10` (Subtle pure-CSS micro-transitions) · Density `8/10` (Dense / Dashboard)
**Token Sources:** [`tokens.json`](./tokens.json) · [`tokens.css`](./tokens.css) · [`preview.html`](./preview.html)

---

## 1. Color System & Elevation Architecture

彻底告别旧版偏蓝灰的泥泞 Slate（`#0b1120` / `#151f33`）与高噪音渐变毛玻璃（`.glass-panel`），改用**纯正中性炭黑 / 石墨（Obsidian-Graphite）五阶表面梯队**，通过明度差 + 顶边 1px 微弱高光（`inset 0 1px 0 rgba(255,255,255,0.06)`）+ 克制 1px 语义边框建立清晰的空间深度。

### 1.1 Surface & Border Tokens

| Layer / Role | Value | CSS Variable | Usage |
| :--- | :--- | :--- | :--- |
| Canvas (L0) | `#09090B` | `--color-background` | 全局画布背景 |
| Inset Well (L-1) | `#070709` | `--color-inset` | 日志流、Diff 代码区、DAG 画布、文本输入框底槽 |
| Sidebar (L0.5) | `#0C0C0F` | `--color-sidebar` | 固定左侧导航栏 |
| Panel / Card (L1) | `#111115` | `--color-card` | 标准内容面板、KPI 卡片、渠道卡片 |
| Elevated (L2) | `#18181D` | `--color-card-elevated` | 悬浮卡片、选中项、弹窗容器、下拉菜单 |
| Control | `#141418` / `#1F1F26` | `--color-control` / `--color-control-hover` | 次按钮、分段控制器底槽、表格 Hover |
| Border Subtle | `rgba(255,255,255,0.07)` | `--color-border-subtle` | 表格分隔线、面板内部分区线 |
| Border Default | `rgba(255,255,255,0.11)` | `--color-border` | 卡片外框、输入框边框、次按钮边框 |
| Border Strong | `rgba(255,255,255,0.18)` | `--color-border-strong` | Hover/Active 边框高亮 |

### 1.2 Foreground & Semantic Status Tokens (WCAG 2.1 AA Verified)

所有可读文本在全部四个深色表面（`#070709` / `#09090B` / `#111115` / `#18181D`）上均经数学对比度校验 **≥ 5.25:1**（超越 AA 4.5:1 门槛）：

| Role | Hex | Contrast on `#111115` / `#18181D` | CSS Variable | Semantic Usage |
| :--- | :--- | :--- | :--- | :--- |
| Primary Text | `#F4F4F6` | `17.15:1` / `16.10:1` | `--color-foreground` | 标题、KPI 数值、节点主名（柔白防 OLED 眩光） |
| Secondary Text | `#A1A1AA` | `7.35:1` / `6.90:1` | `--color-secondary-foreground` | 副标题、正文说明、表头、次要标签 |
| Muted Text | `#8B8B97` | `5.60:1` / `5.25:1` | `--color-muted-foreground` | 时间戳、ID、辅助提示（严禁再使用低对比 `slate-500/600` 展示关键信息） |
| Primary CTA | `#10B981` + `#09090B` ink | `7.84:1` (AAA) | `--color-accent` / `--color-on-accent` | 单屏唯一主操作（批准执行、刷新、保存、新建计划） |
| Success / OK | `#34D399` | `9.80:1` / `9.20:1` | `--color-success` | 在线、可用、已完成、放行 |
| Info / Active / Ring | `#38BDF8` | `8.79:1` / `8.26:1` | `--color-info` / `--color-ring` | 执行中、选中态、焦点环、模型标识 |
| Warning / Pending | `#FBBF24` | `11.28:1` / `10.60:1` | `--color-warn` | **`pending_approval` 待审批最高视觉优先级**、限流、预算 ≥ 70% |
| Danger / Destructive | `#F87171` (text) / `#DC2626` + `#FFF` (btn) | `6.81:1` / `4.83:1` | `--color-danger` / `--color-destructive` | 失败、已耗尽、屏蔽规则、拒绝/中止/删除危险操作 |
| Waiting Deps | `#A5B4FC` | `9.45:1` / `8.87:1` | `--color-deps` | `waiting_deps` 等待前置节点 |

---

## 2. Typography & Numeric Precision

遵循本地桌面端零网络阻塞原则（不强制阻塞 Google Fonts CDN），采用**高精度 UI Sans + 技术 Mono 双栈**：

- **UI Sans (`--font-sans`)**: `'Inter', 'IBM Plex Sans', 'Segoe UI Variable Text', 'Segoe UI', 'PingFang SC', 'Microsoft YaHei UI', system-ui, sans-serif`
- **Data / Code Mono (`--font-mono`)**: `'JetBrains Mono', 'Cascadia Code', 'Fira Code', Consolas, ui-monospace, monospace`
- **Type Scale (Dense Console)**:
  - Page Title (`h1`): `18px` (`1.125rem`), `font-semibold`, `tracking-[-0.02em]`, `leading-tight`
  - Section Title (`h2`): `13px` (`0.8125rem`), `font-semibold`, `tracking-[-0.01em]`
  - Body / Table Cell: `12.5px`–`13px`, `leading-relaxed` (`1.5`)
  - Compact Metadata / Badge / Code: `11px`–`12px`（**严禁正文字号 < 11px**，消灭难以辨认的 `9px`/`10px` 密集小字）
  - KPI Figure: `22px`–`24px`, `font-mono`, `font-semibold`, `tracking-[-0.03em]`, 强制 `tabular-nums`
- **Long Token Resilience**: 所有路径、Branch、Plan ID、Model ID 在 flex/grid 中必须加 `min-w-0`，需要折行处使用 `overflow-wrap: anywhere`，需要单行截断处必须配合可访问展开/完整提示。

---

## 3. Spacing, Radius & Motion Rules (Dials: 5 / 3 / 8)

- **Spacing Scale (`Density 8/10`)**: `--space-xs: 2px`, `--space-sm: 4px`, `--space-md: 8px`, `--space-lg: 12px`, `--space-xl: 16px`, `--space-2xl: 24px`, `--space-3xl: 32px`。
- **Architecture Dimensions**:
  - 侧边栏宽度 `244px`（更紧凑，释放主画布空间）；顶栏高度 `48px`（克制单行，消除臃肿）。
  - 面板统一圆角 `--radius-xl: 12px`（替代过圆的 `rounded-2xl` 16px），内嵌子卡/按钮 `--radius-md: 8px`，徽章/标签 `--radius-sm: 6px` 或 `rounded-full`（仅用于带状态点的状态胶囊）。
- **Motion Discipline (`Motion 3/10` — Pure CSS, Zero GSAP)**:
  - 严格只对 `opacity`、`transform`、`border-color`、`background-color` 做过渡，**严禁动画 `width`/`height`** 引发重排。
  - Enter `180ms cubic-bezier(0.16, 1, 0.3, 1)`，Exit `120ms`（退出快于进入），Hover `150ms`。
  - 完整响应 `@media (prefers-reduced-motion: reduce)`：禁用脉冲与流式虚线动画，静态渲染终态。

---

## 4. Core Component Specifications & Accessibility Guardrails (Priority 1→10)

1. **Dual-Coded Status (`color-not-only`)**: 任何状态（可用/限流/耗尽/离线、待审/执行中/待验收/完成/失败）**严禁仅靠颜色表达**，必须采用 **语义图标 + 语义文字 + 状态色** 三位一体（DAG 节点与图表同样遵守）。
2. **Accessible Modal Primitive (`dialog-focus`)**: 统一抽取轻量 `<Dialog>` 原语，强制具备：打开时焦点移入、Tab 焦点锁定（Focus Trap）、`Esc` 关闭、关闭后焦点归还触发按钮、点击遮罩层可关闭（非强制阻断态）、`aria-labelledby` 完整绑定。
3. **Inline Validation & Destructive Confirmation**:
   - 表单标签全部显式 `<label htmlFor>`，**严禁 placeholder 充当唯一标签**；
   - 错误提示靠近字段并用 `aria-describedby` + `role="alert"` 关联；失败保留已填值；
   - 不可逆危险操作（删除规则/画像/预算、移除工作区/授权父目录、清理 Worktree、中止运行中计划、拒绝计划）必须提供**内联二次确认或明确命名的确认弹窗**（显示目标对象名称，禁止“点击即永久删”）。
4. **Compact Labels & Badges (`compact-label-overflow`)**: 所有状态胶囊、成本标签与技术栈 chip 强制 `whitespace-nowrap shrink-0`，容器用 `flex-wrap gap-1.5`，溢出 `+n` 标签支持点击展开而非仅靠 hover `title`。
5. **Focus Not Obscured**: 全局 `scroll-padding-top: 56px`（抵消 sticky 顶栏高度），统一高可见度 `:focus-visible` 焦点环（`2px solid #38BDF8` + `outline-offset: 2px`），**严禁出现裸 `focus:outline-none` 无替代焦点环**。
6. **Keyboard Shortcuts (Desktop Efficiency)**:
   - `1` / `2` / `3` / `4`（或 `Alt+1~4`）：快速切换 4 大主视图（在非输入焦点时生效，兼容 IME 组合输入 `isComposing` 守卫）；
   - `R`（非输入态）：强制刷新当前数据；
   - `Esc`：关闭当前弹窗/抽屉或取消内联确认；
   - `?`：呼出精简快捷键提示浮层；侧边栏导航项右侧附带克制的 `<kbd>` 键帽提示。

---

## 5. Forbidden Anti-Patterns

- ❌ 粗糙的多层渐变半透明毛玻璃（`.glass-panel` 大面积 `backdrop-blur(12px)`）与蓝紫色霓虹发光/赛博扫描线
- ❌ 散落在 TSX 中的硬编码 Hex（如 `bg-[#0b1120]`、`bg-[#070c17]`、`fill="#18243d"`），全部收口至 `tokens.css`
- ❌ `focus:outline-none` 吞掉键盘焦点环、图标按钮缺 `aria-label`、弹窗缺 `Esc` 与焦点管理
- ❌ 仅靠颜色区分状态、无二次确认的直接删除、Placeholder 充当唯一表单标签
- ❌ 超过 1 个同屏高亮主 CTA（每屏仅 1 个 Emerald 主 CTA，其余操作退居次级中性按钮）
- ❌ 依赖重型第三方 UI/图表/动画库（保持零重依赖，纯 React 19 + Tailwind v4 + lucide-react + 自绘 SVG）
