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
- `passbox_delegate` 和 `passbox_steer` 可传 `request_id`。同一数据目录中，相同工具与参数重用该 ID 时返回原回执和 `replayed: true`。参数冲突或首次请求结果未确认时拒绝重放，调用方先核对任务状态。
- `passbox_collect` 默认等待 600 秒，最多 1,800 秒。独立的 `run_timeout_seconds` 控制 Codex 执行时限，默认 1,800 秒，可设 1 至 86,400 的整数，续轮默认沿用。验证命令另有时限。
- 普通引导按 FIFO 排队或在空闲时启动下一轮。可用 `expected_revision` 核对本任务的起始修订。`reset_context: true` 先核对当前修订，取消活跃轮并确认退出后在原工作区开启新线程，保留文件和历史。
- 出队前重新采集快照并校验输入和预期修订。校验失败或上轮采证不完整时保留队列并设置 `queue_blocked_reason`。此时即使 `idle` 也有待处理指令。确认可以舍弃后，用 `passbox_cancel` 清空队列，再按实际修订提交引导。
- `passbox_cancel` 先标记当前轮取消并清空待处理队列，再等待执行进程退出和修订归档。工作区变更和已采集的证据保留。取消 MCP 请求或 `collect` 等待超时只结束当前等待。

调用方可通过 `model` 和 `reasoning_effort` 覆盖对应轮次的 Codex 配置。Passbox 优先记录显式模型，然后尝试从原生事件或会话记录读取，最后查本机 Codex 配置或记录 CLI 默认来源。

## 目标和版本交接 / Goals and handoffs

Gemini 负责委托、交接和验收。`goal_id` 归组同一用户目标，`role` 与 `parent_task_id` 保留角色和上游关系。可选的 `intent` 取 `implement`、`review` 或 `investigate`。后两者通过提示词约定只读，并在输出结构中增加 `findings`、`coverage` 和 `limitations`。执行仍沿用本机权限，验收时须检查实际文件变化。

`delegate` 和 `steer` 可用 `inputs` 指定已发布的上游任务、修订和关系，续轮省略时继承。`depends_on` 引用依赖，允许跨仓库。`reviews` 只用于同仓库的 `review`，最多指定一个审查对象。Passbox 从归档读取树哈希，核对执行工作区的起始树。`inputs[].match` 比较绑定树与上游最新发布树，返回 `same`、`changed` 或 `unknown`。历史审查缺少绑定时，可依据父任务、仓库、发布时间与起始树推断，并标明 `inferred: true`。树相同仅说明快照一致，审查覆盖仍由主代理判断。

审查报告支持显式的两阶段交接。`reviews.review_phase` 为 `independent` 时先隐藏上游结论，`compare` 在同一审查任务的独立报告发布后通过同线程引导执行。M2 核对源任务、修订、内容摘要、代码树、线程与独立轮身份。M3 通过 stdin 发送脱敏材料，写入完成后才记录交接。M4 分开报告交付范围、逐条回应和分歧，M6 固化修订。两阶段均由协调者或用户显式发起，没有自动审查门禁。详见 [复核协议](skills/passbox/references/protocol.md)。

## 崩溃恢复与写入互斥

同一插件数据目录内，Passbox 按实际执行目录检查写入权。即使另一个任务以 `snapshot` 模式进入空闲任务的 worktree，原任务续跑时也须等待该目录空闲。正在运行的任务保留写入权，直到执行进程退出且修订落地。`reset_context` 也遵守该约束。

每轮的 worker 与恢复操作共用独占锁。`status`、`collect` 和看板刷新发现 worker 异常退出时，只有一个调用方能接管该轮。若记录的写入进程仍可能存活，任务保持 `running`，阶段为 `awaiting_target_exit`。显式取消时，Passbox 只对进程创建时间与记录一致的遗留进程发出终止请求。`pending: true` 和 `confirmed_exited: false` 表示还不能交接工作区。

| 中断位置 | 恢复行为 |
| --- | --- |
| 验证前或验证中 | 恢复过程不运行 `verify_commands`。缺少完整结果时返回 `not_run`，通过 `verification_not_run_reason` 区分恢复、取消和其他原因。恢复中无法确认某条命令曾否执行，不能据此排除副作用。 |
| 验证结束、修订尚未发布 | 读取 `runs/<run_id>/finalization.json` 中的执行结果、快照和已保存的验证结果，继续采证。Git 树缺失或检查点损坏时标记 `evidence_incomplete: true`，保留诊断并暂停待处理的引导。此时不能据空列表或零计数认定没有改动。 |
| `meta.json` 已落盘、`task.json` 尚未更新 | 校验任务、轮次与修订号后直接补齐任务状态，复用已发布的修订和归档引用。 |

## 工作区和 Git 快照

| 模式 | 行为 |
| --- | --- |
| `snapshot`（默认） | Codex 在原工作区执行。Passbox 同一时间只允许一个写入任务占用该工作区。 |
| `worktree` | 创建独立 worktree，默认填入启动快照。委托时绑定 `reviews` 则填入指定修订的最终树并复核，可在上游继续推进时审查旧版。 |

快照用临时 `GIT_INDEX_FILE` 执行 `git add -A` 和 `git write-tree`，保留用户索引。初始快照涵盖当时的已跟踪内容和 Git 未忽略的新文件，已有改动随初始快照进入基线。

Passbox 在 Codex 执行结束后采集快照。如果任务配置了 `verify_commands`，Passbox 会在 MCP 宿主环境中按结构化 `argv` 执行这些命令，再采集验证后的快照。修订记录从任务起点到当前的累计变化、相邻修订的差异，并单独记录轮次开始前的外部变化和验证阶段产生的文件变化。

## 证据与版本

`passbox_collect` 按 `since_revision` 返回增量和累计变更，同修订返回 `unchanged: true`。优先读取 `published_run` 的发布定位和三态，`active_run` 表示正在执行的轮次。旧版顶层字段继续保留。活跃且 `unchanged` 时，顶层 `execution_status` 属于活跃轮，自述、验证及退出信息属于发布轮。预算裁剪可能省略分组。

| 字段 | 来源 |
| --- | --- |
| `execution_status`、`exit_reason` | Codex 进程退出情况和原生事件，记录正常完成、中断、取消及超时等状态。 |
| `reported_status`、`unverified_claims` | Codex 提交的结构化报告，含完成情况、阻塞事项和反证。 |
| `verification_status` | 独立验证结果。`not_run` 时查看 `verification_not_run_reason`，区分未配置、禁用、取消、跳过或恢复。 |
| `observations.execution_delta`、`execution_diff` | 本轮起始树到执行后、验证前的变化。旧 `exec_delta_before_verify` 起点仍是上轮最终树或基线，可能包含轮前漂移。 |
| `artifacts`、`published_run.review` | 产物预览、召回引用和审查报告计数、预算内正文和交接范围。报告内容属于未核验的模型自述。 |

`passbox_recall` 按返回的游标定位读取 UTF-8 字节窗口。新单文件补丁保留原始行尾和空白。读取旧版单文件引用时，若能从完整补丁定位相应文件，则使用该区间，历史文件保持原样。

| 响应 | 默认预算 |
| --- | ---: |
| `status` 文本 | 512 B |
| `collect` 摘要 | 2 KiB |
| `collect` 预览 | 12 KiB / 300 行 |
| `recall` 单页 | 8 KiB |

工具文本响应的序列化上限为 32 KiB。`collect` 支持调整摘要和预览预算，`recall` 支持指定分页大小。只读任务在没有差异预览时可把更多空间留给 Codex 报告，也可通过 `recall_ids.report` 取回完整报告。

## 状态看板

看板是由 [ui/](ui/) 构建的 MCP App。对话内状态卡聚焦当前委托，侧边栏和全局入口按目标、关键词或状态筛选分页，按需加载轮次详情。面板专用的快照和偏好接口仅供应用调用，模型仍使用六个 MCP 工具。

同一任务内按 Codex 线程计算各轮 Token 增量，保留累计快照，标出缺测或计数重置。主代理实测 `caller.usage` 按来源和测量 ID 去重后单独汇总，不从提示词长度推算。

执行拓扑在当前任务视图展示执行轮次、Codex 原生子代理和工具操作，在全部任务总览展示委托和交接。详情展示实际执行路径、待处理的引导及其队列总数。模型调用返回精简文本，供看板渲染的 `structuredContent` 单独使用 240 KiB 上限。

## 构建与验证

`npm run build` 编译 TypeScript，生成 `assets/board.html` 和 `dist/`，并组装可安装的 `dist/plugin-bundle/`。`npm test` 用模拟 Codex CLI 和临时 Git 仓库覆盖 MCP 工作流、会话恢复与取消、工作区快照、证据预算与分页、看板数据。`npm run validate:plugin` 检查插件清单和独立插件包。

[README](README.md) · [MCP 工具协议](skills/passbox/references/protocol.md)
