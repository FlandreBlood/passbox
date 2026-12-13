# Passbox

[中文](#中文) · [English](#english) · [架构设计 / Architecture](ARCHITECTURE.md)

## 中文

Passbox 是一个 Antigravity 插件。在对话里输入 `/passbox`，Gemini 就能把 Git 仓库里的工程任务交给本机 Codex CLI。你可以在看板上跟进执行、补充指令，并用 Git 差异、验证日志和 Codex 的报告验收结果。

### 安装

准备 Node.js 20+、Git、Antigravity CLI（`agy`）和已登录的 Codex CLI。

```sh
git clone https://github.com/FlandreBlood/passbox.git
cd passbox
npm ci
npm run build
agy plugin install ./dist/plugin-bundle
agy plugin list
```

Windows 下可保留迁移目录的联接或符号链接。插件会在启动时解析宿主指定的数据根目录，并在实际位置创建运行文件。迁移后重新加载插件，让新进程使用当前路径。历史任务保持原样。

### 开始使用

在 Antigravity 中打开目标 Git 仓库，在对话里输入一项具体任务。

```text
/passbox 请给这个项目的命令行工具补充 --version，并验证它能打印当前版本。
```

1. **委托**。Gemini 把任务目标、工作区和验收条件交给 Passbox，Codex 在后台执行。
2. **跟进**。在对话中查看状态卡，或从侧边栏和全局入口打开 **Passbox**。需要调整方向时，在详情里提交**快捷引导**。运行中的普通引导按提交顺序在后续轮次执行。
3. **验收**。每轮结束后可查看从任务开始累计的变更、自指定修订以来的差异、Codex 报告，以及已配置的独立验证结果。可以按文件或日志分页读取完整证据。

### 状态看板

| 视图 | 用途 |
| --- | --- |
| 任务队列 | 先搜索仓库、目标、角色或关键词，再按运行中和需关注筛选。计数覆盖所有匹配项，运行中优先。 |
| 审查工作区 | 切换轮次，比较本轮输入和最新发布的 Git 树。点修订号核对对应证据，点目标名聚焦同组任务。 |
| 协作图 | 在当前任务查看轮次、子代理与工具活动。在总览中查看本页任务的交接关系，点击节点返回审查工作区。 |

先看上游版本、验收条件和执行、模型报告、独立验证三栏。未配置验证会单独标明。审查发现、覆盖范围和限制均为模型自报。展开改动与证据可分别读取执行期间、本轮归档和累计补丁。文件链接指向当前工作区，历史内容以归档为准。

看板支持中英文。Codex 同一线程按累计读数求差，缺少读数时标记计量不完整。主代理只汇总明确上报的测量，未上报显示为「—」。片段长度估算另有标记。

### 独立审查

可以直接输入“/passbox 只读分析本项目，另开独立审查，先查源码再逐条对照，列出分歧、证据和漏项”。主代理先收集分析报告，再单独委托审查者。审查者第一轮只收到原始问题和代码，下一轮由主代理显式引导同一线程对照指定报告。也可在符合条件的独立轮下手动发起对照。同一阶段只需提交一次。

看板分别显示代码版本、报告版本、实际随提示发送的材料和逐条回应。点击文件行号查看证据。交接记录不证明模型已读完材料，支持结论也需要人工核查。旧记录缺少交付信息时保持未知。宿主点击确认发生在执行前，单独看待这部分等待。

升级后重新加载 Antigravity，核对看板和服务版本。新轮次还会记录执行进程版本。若服务器与执行进程不匹配，插件会在送往模型前停止。技术参数见 [协议说明](skills/passbox/references/protocol.md)。

### 指定版本审查

为同一目标的委托使用一致的 `goal_id`。实现任务发布 r2 后，调用 `passbox_delegate` 时可传入以下参数。把示例路径和任务 ID 替换为真实值。

```json
{
  "workspace": "E:/projects/orders",
  "objective": "核对订单分页是否漏单，列出覆盖范围与未覆盖情况。",
  "goal_id": "orders-v2",
  "intent": "review",
  "role": "接口审查",
  "inputs": [{"relation": "reviews", "task_id": "pb_implementation", "revision": 2}],
  "contract": {"workspace_mode": "worktree"},
  "request_id": "orders-v2-review-r2"
}
```

独立工作树会加载指定修订。原地模式和后续引导要求执行目录的 Git 树与审查输入相符。换版时可另开独立审查任务，原归档保留。只读意图通过提示词表达，系统权限沿用原生 Codex 设置。旧记录中的版本推断带标记。同树只说明文件内容匹配，验收范围仍需复核。

### 架构概览

Gemini 组织任务并验收，Codex 使用本机配置在指定 Git 工作区执行。Passbox 在两者之间管理后台进程、采集 Git 快照，并按轮次归档和返回证据。

```mermaid
flowchart LR
    gemini["Antigravity / Gemini"] <-->|"任务与结果 · Tasks and results"| passbox["Passbox MCP"]
    passbox -->|"启动或续接 · Run or resume"| codex["Codex CLI"]
    codex -->|"执行 · Work"| repo["Git workspace"]
    repo -->|"Git 快照 · Git snapshots"| passbox
    passbox <-->|"状态与引导 · Status and steering"| board["Passbox Board"]
```

- **工作区**。默认直接使用当前仓库。需要分开执行时，设置 `contract.workspace_mode: "worktree"`，Passbox 会用启动时的快照创建独立 worktree。
- **任务和轮次**。一次委托生成一个任务。每次执行对应一轮，轮次结束后发布证据修订。引导可以续接原 Codex 会话，也可以在当前工作区开新会话。
- **证据**。收集结果分别给出进程状态、Codex 自报和独立验证结果。看板用同一份任务和运行数据展示进度，完整产物按修订归档。

[查看模块图、执行流程和证据格式](ARCHITECTURE.md)

## English

Passbox is an Antigravity plugin that lets Gemini delegate engineering tasks in a Git repository to your local Codex CLI. Use the status board to follow progress, send follow-up instructions, and review Git diffs, verification logs, and the Codex report.

### Install

The [installation commands](#安装) use Node.js 20+, Git, the Antigravity CLI (`agy`), and a signed-in Codex CLI. Build the repository and install the plugin from `dist/plugin-bundle/`.

### Use Passbox

Open the target Git repository in Antigravity and enter a task in chat.

```text
/passbox Add a --version option to this project's CLI and verify that it prints the current version.
```

1. **Delegate.** Gemini hands the objective, workspace, and acceptance criteria to Passbox. Codex runs in the background.
2. **Follow progress.** Use the inline status card or open **Passbox** from the sidebar or global entry point. Use **Quick steer** to send updated instructions. Instructions sent during a run are queued in order for follow-up runs by default.
3. **Review results.** Read the changes since the task began, the delta since a chosen revision, the Codex report, and any configured verification results. Fetch complete diffs and logs by file or artifact as needed.

### Status board

| View | What you can do |
| --- | --- |
| Tasks | Search by repository, role, goal or text. Filter the entire archive before paging. |
| Review | Compare the selected input with the latest published tree. Open a revision, inspect the acceptance criteria, and read the execution, self-report and verification columns separately. |
| Agent map | Inspect one run and its subagents, or switch to the overview for handoffs on the current page. Select a node to review its evidence. |

The bilingual board shows Codex thread deltas and flags gaps. Coordinator usage requires explicit measurements. Files open in the current workspace. Use archived diffs for historical evidence.

The pinned-review example above uses a separate worktree for revision 2. Reuse the same `goal_id` for related tasks. In-place reviews and follow-ups require a matching tree. For a newer tree, start another isolated review or bind the matching revision in a follow-up. Read-only instructions preserve native Codex permissions. Legacy inferences are labeled. Matching trees alone cannot establish verification coverage.

### Architecture overview

Gemini coordinates the task and reviews the result. Codex executes in the chosen Git workspace using its local configuration. Passbox manages the background worker, captures Git snapshots, and publishes evidence at the end of each run.

Passbox uses the current Git workspace by default. Set `contract.workspace_mode` to `worktree` to start in a separate worktree created from the initial snapshot. Follow-up instructions can resume a Codex thread or start a fresh one in the same execution workspace. Each evidence revision records process status, the Codex report, and independent verification results.

[Architecture diagram and design details](ARCHITECTURE.md)

## MCP 工具 / MCP tools

| Tool | 用途 / Purpose |
| --- | --- |
| `passbox_delegate` | 按任务目标和 Git 仓库绝对路径启动后台执行。 / Start a background run from an objective and an absolute Git workspace path. |
| `passbox_collect` | 等待下一份证据修订，或读取已有修订。 / Wait for a new evidence revision or read an existing one. |
| `passbox_status` | 查询状态或打开看板。 / Read task status or open the board. |
| `passbox_steer` | 补充指令，续接原会话或开启新会话。 / Send instructions and resume the thread or start a fresh one. |
| `passbox_recall` | 分页读取归档的差异、日志和报告。 / Page through archived diffs, logs, and reports. |
| `passbox_cancel` | 停止执行并保留工作区结果和证据。 / Stop an active run and retain workspace changes and evidence. |

`passbox_collect` 默认等待 600 秒，`wait_seconds` 最多可设为 1,800 秒。 / Collect waits for 600 seconds by default and accepts up to 1,800 seconds via `wait_seconds`.

详细字段和兼容说明见 [协议与引导参考 / Protocol & steering reference](skills/passbox/references/protocol.md)。

## 开发 / Development

MCP 服务与执行逻辑位于 `src/`，看板源码位于 `ui/`。 / The runtime lives in `src/` and the board in `ui/`.

```sh
npm ci
npm run typecheck
npm test
npm run validate:plugin
```

`npm test` 先构建运行时和插件包，再用模拟 Codex CLI 和临时 Git 仓库运行测试。`npm run validate:plugin` 用 `agy` 校验清单和构建好的插件包。 / The test suite builds the plugin and runs against a mock Codex CLI and temporary Git repositories. Plugin validation checks the manifest and built bundle with `agy`.

[工具协议 / Tool protocol](skills/passbox/references/protocol.md) · [架构设计 / Architecture](ARCHITECTURE.md) · [MIT License](LICENSE)
