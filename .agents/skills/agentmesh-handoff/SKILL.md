---
name: agentmesh-handoff
description: >-
  Standard operating procedure for AgentMesh cross-conversation continuity:
  cold-start resuming from docs/PROGRESS.md, incremental milestone checkpointing,
  and clean session handoff when context approaches capacity or a phase completes.
---

# AgentMesh 无缝跨对话交接与续接手册（SOP）

本技能确保无论项目跨越多少个 Antigravity 对话，进度、踩坑经验、Git 状态与下一步行动都**零丢失、零重复摸索**。

---

## 流程 A：新对话冷启动续接（Cold-Start Resume）

在全新对话的首轮执行：
1. 读取 `docs/PROGRESS.md` 全文。
2. 运行 `git status -sb` 和 `git log -n 5 --oneline`，核对 `Last Git Commit` 与工作区现状是否一致。
   - 若发现未提交改动，先用 `git diff --stat` 快速确认来源，并与 `docs/PROGRESS.md` 中的“未提交/进行中状态”比对。
3. 只读取 `docs/ARCHITECTURE_PLAN.md` 中对应 `Current Phase` 的章节与当前任务所需的接口契约。
4. 若当前任务涉及 DSH 接口且 `docs/DSH_INTEGRATION_NOTES.md` 已存在，顺带读取该笔记。
5. 向用户做 3～5 行极简播报（当前阶段、已完成到哪、本轮要做的任务 ID），随即开始执行 `Exact Next Action`。

---

## 流程 B：上下文接近上限或阶段完成时的无缝交接（Session Handoff）

当触发交接条件（用户请求交接、到达 `★ 建议交接点`、或上下文明显变重）时，**严格按以下 5 步收尾**：

### Step 1：收敛代码与验证状态
- 若正在做某个小任务且接近收尾，先跑完该子任务的编译/测试并收口；
- 若中途暂停且测试尚未全绿，明确记下失败的命令与报错要点，**不要为了凑状态删测试或跳过检查**。
- 停止所有临时后台测试进程，避免残留端口占用。

### Step 2：Git 检查点提交
- 运行 `git status -sb`。
- 对已完成并验证通过的代码和文档改动执行原子提交，提交信息带上任务 ID：
  ```bash
  git add <changed-files>
  git commit -m "feat(P0-3): verify dsh-bridge-plugin minimal prototype"
  ```
- 若有半成品不适合提交到主分支，留在工作区但必须在 `docs/PROGRESS.md` 中明确列出未提交文件清单及原因。

### Step 3：更新 `docs/PROGRESS.md`（务必精简，<= 200 行）
更新以下 4 处，**覆盖旧快照而不是无限追加**：
1. **顶部状态总览表**：更新 `Current Phase`、`Next Task ID`、`Overall Status`（`IN_PROGRESS` / `READY_FOR_NEXT_PHASE` / `BLOCKED`）、`Last Updated`、`Last Git Commit`、`Active Blockers`。
2. **全阶段任务清单**：精确更新 `[x]` / `[/]` / `[!]`。
3. **最新交接快照（Latest Handoff Snapshot）**：
   - `本轮已完成`：列出刚落地的核心模块与关键文件路径（3～6 条）。
   - `新验证的关键事实与踩坑备忘`：把本轮踩过且下轮可能复现的坑浓缩成 1～3 句话保留，淘汰过时信息。
   - `未完成/未提交说明`：如有残留状态写清文件路径与现象；无则写“工作区干净”。
   - `下一对话精确起点 (Exact Next Action)`：写清下一对话第 1 步要改哪个文件、跑哪条命令、目标验收是什么。
4. **外部配置改动台账**：若有修改 `~/.dsh` 或 `~/.gemini`，补齐备份路径与回滚命令。

### Step 4：归档到 `docs/SESSION_LOG.md`
在 `docs/SESSION_LOG.md` 末尾追加一段 5～8 行记录（Session 编号递增），然后把 `docs/PROGRESS.md` 与 `docs/SESSION_LOG.md` 的更新一起提交：
```bash
git add docs/PROGRESS.md docs/SESSION_LOG.md
git commit -m "chore(handoff): checkpoint progress after <TaskID>"
```

### Step 5：输出给用户的「一键续接提示词」
在最终回复末尾，提供一段用户可直接复制到全新对话的简短提示词，格式如下：

> **本轮交接已完成**（进度已落盘至 `docs/PROGRESS.md` 并提交 Git 检查点）。你可以直接打开一个**新对话**，粘贴下面这句话无缝继续：
>
> ```text
> 继续推进 agentmesh 项目，请按 AGENTS.md 规范先读取 docs/PROGRESS.md 并从当前 Exact Next Action 继续执行。
> ```
