# Passbox

[中文](#中文) · [English](#english)

## 中文

Passbox 是一个 Antigravity 插件。在对话中输入 `/passbox`，Gemini 就可以把当前 Git 仓库里的任务交给本机 Codex CLI。你可以在状态面板跟进执行，查看 Git 差异和验证结果，或给 Codex 发一条引导继续处理。

### 安装

准备 Node.js 20+、Git、Antigravity CLI（`agy`）以及已登录的 Codex CLI。

```sh
git clone https://github.com/FlandreBlood/passbox.git
cd passbox
npm ci
npm run build
agy plugin install ./dist/plugin-bundle
agy plugin list
```

### 开始使用

在 Antigravity 中打开目标 Git 仓库，然后在对话中输入：

```text
/passbox 请给这个项目的命令行工具补充 --version，并验证它能打印当前版本。
```

委托后可以在对话里的状态卡查看进度，也可以从 Antigravity 的侧边栏或全局入口打开 **Passbox**。执行结束后，对话会收到本轮变更、验证结果和 Codex 的报告。需要调整方向时，可以在面板提交**快捷引导**，让 Codex 在下一轮处理。

### 状态面板

| 视图 | 可以做什么 |
| --- | --- |
| 任务队列 | 浏览任务，筛选运行中和异常任务，切换当前任务。 |
| 执行拓扑 | 查看当前任务的执行轮次和 Codex 子代理，也可以切换到全部任务总览。 |
| 详情 | 切换执行轮次，查看发给 Codex 的提示词、实时事件、文件变更和独立验证结果。 |

面板支持中英文切换。Codex 上报的 Token 用量可在任务、执行轮次和对应事件中查看，涵盖输入、缓存、输出和推理等已上报字段。提示词和日志片段的长度估算单独显示。

### 一次典型委托

```mermaid
flowchart LR
    chat["Antigravity · Gemini"] -->|"委托 / Delegate"| passbox["Passbox"]
    passbox -->|"启动或续接 / Run or resume"| codex["Codex CLI"]
    codex -->|"修改 / Edit"| repo["Git 仓库 / Git workspace"]
    repo -->|"采集差异 / Capture diff"| passbox
    passbox -->|"汇报结果 / Report results"| chat
```

默认在原工作区执行，用 Git 快照记录变更。需要独立工作区时，可在任务约定中指定 `workspace_mode: "worktree"`。收集结果同时提供从任务开始累计的变更和自指定修订以来的差异。配置了 `verify_commands` 时，Passbox 会执行这些命令并记录验证结果。执行状态、Codex 自报和独立验证结果各有对应字段。

## English

Passbox is an Antigravity plugin that delegates work in a Git repository to your local Codex CLI. Invoke `/passbox` in chat to let Gemini hand off a task. Follow the run in the status board, review Git diffs and verification results, or steer Codex as it works.

### Install

The [installation commands](#安装) use Node.js 20+, Git, the Antigravity CLI (`agy`), and a signed-in Codex CLI. The build produces the installable plugin at `dist/plugin-bundle/`.

### Use Passbox

Open the target Git repository in Antigravity and enter a task in chat:

```text
/passbox Add a --version option to this project's CLI and verify that it prints the current version.
```

Follow the inline status card or open **Passbox** from the sidebar or global entry point. When the run finishes, chat receives the changes, verification results, and Codex's report. Use **Quick steer** in the board to send instructions for the next run.

### Status board

| View | What you can do |
| --- | --- |
| Tasks | Browse tasks, filter for active runs or issues, and select a task. |
| Flow | Inspect the selected task's runs and Codex subagents, or switch to the all-tasks overview. |
| Inspector | Switch runs and inspect the Codex prompt, live events, changed files, and independent verification results. |

The board supports English and Chinese. It shows token usage reported by Codex on tasks, runs, and events, with input, cache, output, and reasoning counts where available. Length estimates for displayed prompts and log excerpts are labeled separately.

Passbox runs in the current workspace by default and captures changes with Git snapshots. Set `workspace_mode: "worktree"` in the task contract to use a separate worktree. Collect returns both the full change ledger and the delta since the requested revision. Passbox runs any configured `verify_commands` and tracks execution status, Codex's report, and independent verification in separate fields.

## MCP 工具 / MCP tools

| Tool | 用途 / Purpose |
| --- | --- |
| `passbox_delegate` | 接受任务目标和 Git 仓库绝对路径，启动后台运行。 / Start a background run from an objective and an absolute Git workspace path. |
| `passbox_collect` | 等待修订并收集差异、验证结果和报告。 / Wait for a revision and collect diffs, verification results, and the report. |
| `passbox_status` | 查询任务状态或打开面板。 / Read task status or open the board. |
| `passbox_steer` | 续接 Codex 会话，可选重置上下文。 / Resume the Codex session, optionally with fresh context. |
| `passbox_recall` | 分页读取归档的差异、日志和报告。 / Page through archived diffs, logs, and reports. |
| `passbox_cancel` | 结束正在运行的任务，保留已采集的证据。 / Stop an active run and keep the evidence already captured. |

`passbox_collect` 默认等待 600 秒，可通过 `wait_seconds` 请求最多 1,800 秒。 / Collect waits for 600 seconds by default and accepts up to 1,800 seconds via `wait_seconds`.

## 开发 / Development

界面源码在 `ui/`，MCP 服务和执行逻辑在 `src/`。构建会生成 `assets/board.html`、`dist/` 和独立插件包。 / The board source lives in `ui/`, and the MCP server and runtime in `src/`. The build generates `assets/board.html`, `dist/`, and the standalone plugin bundle.

```sh
npm ci
npm run typecheck
npm test
npm run validate:plugin
```

`npm test` 会先构建，再用模拟 Codex CLI 运行测试。`npm run validate:plugin` 使用 `agy` 校验插件清单和构建后的插件包。 / Tests build the plugin and run with a mock Codex CLI. Plugin validation uses `agy` to check the manifest and built bundle.

[工具协议 / Tool protocol](skills/passbox/references/protocol.md) · [架构 / Architecture](ARCHITECTURE.md) · [MIT License](LICENSE)
