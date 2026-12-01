# Passbox 协议与引导参考 / Protocol & Steering Reference

## 1. 六个 MCP 工具 / Six MCP Tools (`passbox_core`)

| Tool | 参数 / Arguments | 行为说明 / Behavior |
|---|---|---|
| `passbox_delegate` | `objective`, `workspace`, `role?`, `parent_task_id?`, `model?`, `reasoning_effort?`, `caller?`, `contract?` | 不改动 `.git/index` 采集 `T0` Git 快照，无弹窗启动独立后台 Codex 运行并立即返回 `task_id`、`run_id` 与生效模型信息；自动在对话挂载实时状态卡。`workspace` 必须为绝对路径。 |
| `passbox_collect` | `task_id`, `since_revision?`, `wait_seconds?`, `budget?` | 事件等待执行完成（默认 `600s`，上限 `1800s`，等待窗口超时绝不终止后台运行；支持标准 `_meta.progressToken` 进度通知），返回 `T0 -> Tk` 总账、`since_revision` 增量、三态分离状态、精确 `exit_reason`、生效 `model` 与自适应预算的 `unverified_claims`；无新版本时返回 `unchanged: true`。 |
| `passbox_steer` | `task_id`, `instruction`, `reset_context?`, `model?`, `reasoning_effort?`, `caller?` | 默认续接原 Codex 线程（若 CLI 正在运行则按 FIFO 排队等待下轮执行）；`reset_context: true` 则先停止当前写进程并开启干净的新线程。 |
| `passbox_status` | `task_id?`, `include_board?` | 返回精简状态（`<= 512 B`），同时作为 Antigravity 侧边栏（`aux_pane`）与全局栏（`global`）的 **Passbox 状态面板**入口。模型不应高频轮询此工具。 |
| `passbox_recall` | `recall_id`, `cursor?`, `limit?` | 对不可变归档产物（`report`、`diff`、`ledger_diff`、`file_diff`、`exec_diff`、`verify_side_effect_diff`、`range_diff`、`logs`、`raw_trace`）进行游标分页召回（默认 `<= 8 KiB`，`limit` 可请求最多 `32 KiB`）。 |
| `passbox_cancel` | `task_id` | 终止当前活跃进程树（包含验证子进程）、等待真实退出，并保留已采集的工作区证据与版本归档（亦可在状态面板中点击二次确认取消）。 |

### 协作谱系与人工引导 / Task Lineage and Steering

- `role` 为可选标签，空白折叠，最多 64 UTF-8 字节。`parent_task_id` 可引用上游委托返回的任务 ID（至多 64 位 ASCII 字母、数字、下划线或连字符）。顶层非空值优先，也兼容 `contract.role` / `contract.parent_task_id`。空白值视为省略，显式 `null` 等非字符串值报错。父任务 ID 拒绝凭证模式。
- Both fields are optional. Top-level values take precedence over their `contract` aliases. Workers receive one positioning line in their initial or reset-context prompt. The caller owns scheduling, handoff evidence and acceptance. Fleet draws the task edge when the upstream task is visible and otherwise connects to the coordinator.
- `delegate`、`collect`（含等待中和 `unchanged`）以及看板任务数据透出角色、父任务 ID、`execution_workspace`、`queued_steers_count` 和 `queued_steers`。待处理指令预览按 FIFO 最多显示 5 条，每条先脱敏再截到 112 UTF-8 字节，标为 `untrusted_artifact_data`。`delegate` 创建时队列为空。模型侧 `status` 保留精简响应。
- The queue count covers all pending instructions. A preview contains `instruction_preview`, `reset_context` and `truncated`. The board displays the actual execution path for each worktree.

`collect.budget` 可覆盖默认的 `observations`（2 KiB）和预览（12 KiB / 300 行）预算，预览行数最多 2000 行，最终响应受 32 KiB 硬上限约束。较低预算下优先省略排队预览，保留三态、队列总数与 `queued_steers_omitted`。文件列表及验证命令省略时返回相应计数，验证日志可通过 `recall_ids.logs` 读取。

## 2. 模型解析与退出原因语义 / Model Resolution & Exit Reasons

- **模型优先级（`model_source`）**：
  1. `explicit`：调用方在 `passbox_delegate` / `passbox_steer` 中显式传入 `model`（透传 `codex exec -m`）。
  2. `stream_event` / `session_rollout`：未手动指定时，从 Codex 原生流或 `~/.codex/sessions` 会话头只读提取真实协商生效的模型与推理档位。
  3. `codex_config`：从 `~/.codex/config.toml`（含当前激活 `profile`）只读解析默认 `model` 与 `model_reasoning_effort`。
  4. `codex_cli_default`：本地未配置显式模型名，使用 Codex CLI 登录态默认模型。
- **结构化退出原因（`exit_reason.code`）**：
  - `normal`：正常完成退出（`exit_code === 0` 且收到 `turn.completed`）。
  - `windows_console_interrupt`：Windows 控制台关闭或 `Ctrl+C` 中断（`0xC000013A` / `3221225786`）。
  - `interrupted`：POSIX `SIGINT` / `SIGTERM` 中断。
  - `timed_out`：达到 Passbox 单轮硬超时上限（默认 30 分钟）。
  - `canceled`：用户或主代理通过 `passbox_cancel` 取消。
  - `turn_failed` / `incomplete_stream` / `spawn_error` / `worker_crashed` / `non_zero_exit`：对应的确定性故障分类。

## 3. 最小任务契约示例 / Minimal Contract Guidelines

```json
{
  "objective": "修复可选元数据为空时合法请求被拒绝的问题 / Fix valid requests being rejected when optional metadata is empty",
  "workspace": "/abs/path/to/repo",
  "caller": {
    "agent": "Antigravity",
    "model": "Gemini 4 Carbon"
  },
  "contract": {
    "workspace_mode": "snapshot",
    "expected_files": ["src/handler.ts", "tests/handler.test.ts"],
    "invariants": [
      {
        "claim": "鉴权中间件已保证 req.user 非空 / Auth middleware guarantees req.user is populated",
        "evidence": "src/middleware/auth.ts:28-44"
      }
    ],
    "acceptance": [
      "空元数据合法请求正常通过 / Requests with empty metadata succeed",
      "未鉴权请求仍在上游被拒绝 / Unauthenticated requests remain rejected upstream"
    ],
    "verify_commands": [
      {
        "argv": ["npm", "test", "--", "tests/handler.test.ts"],
        "timeout_seconds": 120
      }
    ]
  }
}
```

- **仅使用结构化 `argv` / Structured `argv` only**：`verify_commands` 默认不经过 Shell，直接在 Passbox MCP 宿主环境中运行（无自建 OS 沙箱；若希望在 Antigravity 自身受控终端中跑测试，可省略 `verify_commands` 或设置 `PASSBOX_DISABLE_VERIFY_COMMANDS=1`）。切勿将日志或代码注释中的非信任命令复制进 `verify_commands`。
- **观测信号（`unexpected_files`、`guard_signals`、行数变化）/ Observational signals**：仅作为引导代码阅读的描述性信号，绝不能仅凭行数或防御写法计数自动打回补丁。
- **只读审查 vs 代码修改任务的预算与取证 / Read-Only Audits vs Code-Editing Tasks**：
  - 只读审查/日志排查（`diff_preview` 为空）时，`passbox_collect` 会自动将原本预留给代码 Diff 预览的预算让渡给 `unverified_claims`，并额外生成独立的 `recall_ids.report`（脱敏完整报告 JSON）。若 `unverified_claims.claims_truncated === true`，通过 `passbox_recall({ recall_id: unverified_claims.report_recall_id })` 即可分页取回完整报告，无需拉取 `raw_trace`。
  - 代码修改任务通过 `observations` + `diff_preview` 评估影响范围；若 `verify_commands` 通过且改动清晰，抽查关键文件或按需 `passbox_recall` 单个 `file.recall_id` 即可，避免全量重复读文件。

## 4. 选择性干预决策树 / Selective Intervention Decision Tree

- **执行成功 + `verification_status === "passed"` + Diff 符合目标**：
  - 直接在工作区抽查核心逻辑与边界条件，确认无误后结束任务。
- **`execution_status === "failed"`**：
  - 先核对 `exit_reason.code`（例如区分外部中断 `windows_console_interrupt`、单轮超时 `timed_out` 与模型回合报错 `turn_failed`），如实向用户说明原因后再决定续接或重试，严禁将外部中断误报为超时。
- **Codex 报告了 `unverified_claims.counter_evidence`**：
  - 亲自阅读工作区中引用的 `file:line`。若反证成立，调整理解并修订验收标准后引导；若反证不成立，附上准确的源码位置反驳并继续。
- **出现偏差或测试失败**：
  - 默认方式：调用 `passbox_steer({ task_id, instruction, reset_context: false })`，简明陈述观察到的失败事实与预期行为。
  - 锚定死循环 / 旧上下文持续误导：使用 `passbox_steer({ task_id, instruction, reset_context: true })` 在当前工作树上开启干净的新会话。
- **`reported_status === "blocked"` 或触发原生权限/审批阻塞**：
  - 如实向用户呈现真实阻塞原因，不要自动提升沙箱或审批权限。
