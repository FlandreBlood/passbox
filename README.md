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
| 任务队列 | 筛选和切换任务，查看任务状态、协作角色和 Token 用量。 |
| 执行拓扑 | 在**当前任务**中查看执行轮次、Codex 子代理和工具活动。切到**全部任务总览**可查看任务之间的委托与交接。 |
| 详情 | 切换轮次，查看实际工作区、提示词、实时事件、文件差异、验证结果和待执行的引导。 |

看板支持中英文切换。Token 用量来自 Codex 上报的事件，可按任务、轮次和事件查看。提示词和日志片段的长度估算另有标记。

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
| Tasks | Filter and select tasks. See status, collaboration roles, and token usage. |
| Flow | Inspect a task's runs, Codex subagents, and tool activity. Switch to the all-tasks overview to see delegation and handoffs. |
| Inspector | Switch runs and review the execution workspace, prompt, live events, file changes, verification, and queued instructions. |

The board supports English and Chinese. It shows Codex-reported token usage by task, run, and event. Estimates for displayed prompts and log excerpts have their own labels.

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
