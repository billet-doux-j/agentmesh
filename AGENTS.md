# AgentMesh 工作区开发与跨对话无缝续接规范

本文件由 Antigravity 在 `<REPO_ROOT>` 下的**每一次新对话**自动加载，所有在此工作区工作的 Agent 必须严格遵守。

---

## 1. 新对话冷启动协议（Cold-Start Boot Protocol）

每次开启全新对话，在编写任何代码或向用户提问之前，**必须按顺序执行以下 3 步**：

1. **读取单一事实源**：完整阅读 `docs/PROGRESS.md`（获取当前 Phase、`Next Task ID`、已验证环境事实、踩坑备忘、最新交接快照与精确起点）。
2. **核对仓库状态**：执行 `git status -sb` 与 `git log -n 5 --oneline`，确认工作区是否干净或有上一轮遗留的未提交改动。
3. **按需读取蓝图**：只读取 `docs/ARCHITECTURE_PLAN.md` 中与当前 `Active Phase` 及接口契约相关的章节（**不要**在启动时通读 `docs/SESSION_LOG.md` 或无关旧代码，避免浪费上下文窗口）。

完成上述 3 步后，用 3～5 行简洁汇报当前进度与下一步目标，然后直接开始执行 `Next Task ID`（除非存在标记为 `[!]` 的阻塞项需要用户拍板）。不要重复询问 `docs/ARCHITECTURE_PLAN.md` 第 2 节中用户已确认过的需求。

---

## 2. 分阶段渐进执行纪律（Step-by-Step Discipline）

1. **严格按任务 ID 顺序推进**（`P0-1` → `P0-2` → … → `P3-3`），一次聚焦 1 个任务 ID；开始前先在 `docs/PROGRESS.md` 把该任务标记为 `[/]`。
2. **先验后标**：只有当该任务对应的类型检查、单测或集成验收命令实际运行并通过后，才允许在 `docs/PROGRESS.md` 标为 `[x]`。
3. **即时落盘防丢失**：**每完成 1 个小任务 ID，立即更新 `docs/PROGRESS.md` 并做一次清晰的 Git Commit**（例如 `feat(P1-1): implement 4-source DSH quota aggregator`）。绝不要攒到对话快满才一次性更新进度！
4. **单轮任务量控制**：为保证上下文质量与交接丝滑，每个对话推荐推进 **1～2 个中等任务**（或在到达 `★ 建议交接点` 时主动提醒交接）。

---

## 3. 上下文快满 / 无缝交接协议（Seamless Handoff Protocol）

出现以下任一情况时，**立即激活工作区技能 `agentmesh-handoff` 并执行完整交接流程**：
- 用户提到「上下文快满了 / 准备开新对话 / 交接一下 / 总结保存进度」；
- 当前对话已完成了 `★ 建议交接点` 对应的里程碑；
- Agent 自身已执行大量工具调用、读取了较多长文件，感觉到上下文正在变重，且刚完成一个原子子步骤（此时**主动提示用户**可以安全切新对话，并先写好交接快照）。

交接必须保证：
1. 代码处于可编译或明确标注未完成点的稳定状态，已通过验收的部分已提交 Git Commit；
2. 更新 `docs/PROGRESS.md`（保持全文紧凑，控制在 200 行以内）：刷新顶部状态表、复选框、**最新交接快照**（已完成什么 / 新发现与避坑 / 未提交改动或阻塞 / **下一对话精确起点**）；
3. 向 `docs/SESSION_LOG.md` 末尾追加一条 5～8 行的精简归档；
4. 在回复末尾向用户输出**一行可直接复制粘贴到新对话的续接指令**。

---

## 4. 安全、隐私与本机环境红线

1. **严禁接触敏感凭据**：任何脚本、命令、日志、测试或文档中，**严禁读取、打印、记录或提交** `%USERPROFILE%\.dsh\.credentials.yaml`、`%USERPROFILE%\.dsh\workbuddy-vault` 或任何 API Key / Token / Cookie。
2. **外部配置修改必先备份**：修改 `%USERPROFILE%\.dsh\profiles\desktop\` 或 `%USERPROFILE%\.gemini\config\` 下的任何文件前，必须先创建带时间戳的备份，并在 `docs/PROGRESS.md` 第 4 节登记备份路径和一键回滚命令。
3. **工具链约束**：目标运行环境为 Windows PowerShell，需安装 Node `>= 24`、Bun `>= 1.4`、Git `>= 2.40`；构建 Tauri v2 桌面安装包另需 Rustup 与 MSVC Build Tools。
4. **优先复用官方协议与文档化接口**：控制 DSH 时严格遵循 Cordis 插件与官方 Headless/ACP 接口，不做权限绕过或脆弱 GUI 模拟。
