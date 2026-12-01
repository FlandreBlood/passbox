# Passbox 架构设计 / Architecture

本文描述 Passbox 0.2.0 中 v0.3 架构的实现。Gemini 在 Antigravity 中组织任务、选择工作区并验收结果，Codex 通过本机 CLI 执行。Passbox 用本地 stdio MCP 服务连接两端，把每轮执行整理成可查询的证据。

## 模块和数据流

```mermaid
flowchart LR
    chat["Antigravity / Gemini"] -->|"/passbox"| api["M1 MCP 任务接口"]
    board["Passbox 看板"] <-->|"状态快照与操作"| api

    subgraph passbox["Passbox 本地运行时"]
        api --> manager["M2 会话与工作区"]
        manager --> adapter["M3 Codex CLI 适配器"]
        manager --> collector["M5 Git 快照与验证"]
        adapter -->|"事件、报告"| archive["M6 轨迹与归档"]
        collector -->|"差异、验证日志"| archive
        manager --> firewall["M4 证据防火墙"]
        archive --> firewall
        firewall -->|"结构化响应"| api
    end

    adapter <-->|"启动、续接与事件"| codex["本机 Codex CLI"]
    codex -->|"执行任务"| workspace["Git 工作区 / worktree"]
    workspace -->|"Git 树快照"| collector
```

| 模块 | 源码 | 职责 |
| --- | --- | --- |
| M1 任务接口 | [src/interface](src/interface/) | 注册六个面向模型的 MCP 工具，提供对话状态卡和面板资源。 |
| M2 会话管理 | [src/session](src/session/) | 管理任务、轮次和修订，启动后台 worker，恢复异常中断的任务状态，处理引导队列、取消和工作区互斥。 |
| M3 Codex 适配器 | [src/adapters](src/adapters/) | 调用 `codex exec` 或 `codex exec resume`，解析 NDJSON 事件、退出原因和结构化报告。 |
| M4 证据防火墙 | [src/firewall](src/firewall/) | 标明产物和模型声明的来源，按输出预算组织摘要、预览和分页入口。 |
| M5 证据采集 | [src/evidence](src/evidence/) | 采集 Git 树快照，比较文件变更，运行任务指定的验证命令。 |
| M6 轨迹与归档 | [src/observability](src/observability/) | 存储任务状态、运行事件和不可变证据，提供脱敏和游标分页。 |

[插件清单](.antigravity-plugin/plugin.json) 与 [MCP 配置](mcp_config.json) 定义宿主入口。[/passbox Skill](skills/passbox/SKILL.md) 随用户显式调用启动工作流。Codex 在实际执行工作区中读取项目指令，并沿用本机的登录、配置和权限设置。任务状态、归档和受管理的 worktree 存在插件数据目录，通常由 `PLUGIN_DATA` 提供，可用 `PASSBOX_DATA_DIR` 指定路径。

## 一次委托如何执行

```mermaid
sequenceDiagram
    participant G as Gemini
    participant P as Passbox MCP
    participant W as 后台 worker
    participant C as Codex CLI

    G->>P: delegate（目标、Git 路径、验收条件）
    P->>P: 选择执行工作区并记录基线
    P->>W: 启动执行轮次
    P-->>G: task_id、run_id 与状态卡
    W->>C: exec 或 exec resume
    G->>P: collect（since_revision）
    C-->>W: JSON 事件与结构化报告
    W->>W: 采集 Git 快照、按配置运行验证、发布修订
    P-->>G: 累计变化、增量、验证结果与归档引用
```

- `task_id` 标识一个任务。`run_id` 标识一次执行。`revision` 标识一份已发布的证据版本。
- `passbox_collect` 在新修订可用时返回。请求默认可等待 600 秒，最多 1,800 秒。等待结束后，后台 worker 按自己的生命周期继续执行，直至完成、取消或达到执行时限。
- 普通 `steer` 在空闲时启动下一轮。当前轮运行时，指令按提交顺序排队。`reset_context: true` 会终止仍在写入的当前轮，并在同一工作区开启新 Codex 线程，保留文件和已发布的修订。
- `passbox_cancel` 终止当前执行的进程树，保留工作区变更和已采集的证据。
- `role` 与 `parent_task_id` 记录任务角色和上游任务。Gemini 决定何时委托及如何交接。看板根据父任务 ID 绘制任务间的连接。

调用方可通过 `model` 和 `reasoning_effort` 覆盖对应轮次的 Codex 配置。Passbox 优先记录显式模型，然后尝试从原生事件或会话记录读取，最后查本机 Codex 配置或记录 CLI 默认来源。

## 工作区和 Git 快照

| 模式 | 行为 |
| --- | --- |
| `snapshot`（默认） | Codex 在原工作区执行。Passbox 同一时间只允许一个写入任务占用该工作区。 |
| `worktree` | Passbox 创建独立 worktree，并用启动时的 Git 树快照填充文件，可用于并行写入或分开审查。 |

快照用临时 `GIT_INDEX_FILE` 执行 `git add -A` 和 `git write-tree`，保留用户索引。初始快照涵盖当时的已跟踪内容和 Git 未忽略的新文件，已有改动随初始快照进入基线。

Passbox 在 Codex 执行结束后采集快照。如果任务配置了 `verify_commands`，Passbox 会在 MCP 宿主环境中按结构化 `argv` 执行这些命令，再采集验证后的快照。修订记录从任务起点到当前的累计变化、相邻修订的差异，并单独记录轮次开始前的外部变化和验证阶段产生的文件变化。

## 证据与版本

`passbox_collect` 接收调用方已持有的 `since_revision`，按该修订生成增量，并附上累计变更的统计与文件列表。修订号相同时返回 `unchanged: true`。报告、差异、日志和可见的 Codex 原始事件以归档引用标识，供 `passbox_recall` 按游标读取。

| 字段 | 来源 |
| --- | --- |
| `execution_status`、`exit_reason` | Codex 进程退出情况和原生事件，记录正常完成、中断、取消及超时等状态。 |
| `reported_status`、`unverified_claims` | Codex 提交的结构化报告，含完成情况、阻塞事项和反证。 |
| `verification_status` | Passbox 执行 `verify_commands` 的结果。省略验证命令时为 `not_run`。 |
| `observations`、`artifacts` | Git 变更统计、文件和日志预览、证据引用。 |

| 响应 | 默认预算 |
| --- | ---: |
| `status` 文本 | 512 B |
| `collect` 摘要 | 2 KiB |
| `collect` 预览 | 12 KiB / 300 行 |
| `recall` 单页 | 8 KiB |

工具文本响应的序列化上限为 32 KiB。`collect` 支持调整摘要和预览预算，`recall` 支持指定分页大小。只读任务在没有差异预览时可把更多空间留给 Codex 报告，也可通过 `recall_ids.report` 取回完整报告。

## 状态看板

看板是由 [ui/](ui/) 构建的 MCP App。对话内状态卡聚焦当前委托，侧边栏和全局入口提供多任务视图。面板读取结构化任务快照，按需加载所选任务和轮次的详情。运行期间展示提示词、阶段、命令、工具调用和 Token 用量，结束后可回看归档的活动摘要及该轮修订。

执行拓扑在当前任务视图展示执行轮次、Codex 原生子代理和工具操作，在全部任务总览展示委托和交接。详情展示实际执行路径、待处理的引导及其队列总数。模型调用返回精简文本，供看板渲染的 `structuredContent` 单独使用 240 KiB 上限。

## 构建与验证

`npm run build` 编译 TypeScript，生成 `assets/board.html` 和 `dist/`，并组装可安装的 `dist/plugin-bundle/`。`npm test` 用模拟 Codex CLI 和临时 Git 仓库覆盖 MCP 工作流、会话恢复与取消、工作区快照、证据预算与分页、看板数据。`npm run validate:plugin` 检查插件清单和独立插件包。

[README](README.md) · [MCP 工具协议](skills/passbox/references/protocol.md)
