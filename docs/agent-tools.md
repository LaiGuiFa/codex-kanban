# 本地 Agent 工具

适用版本：1.1.0。 本文只描述外部 MCP Agent 的授权、工具和容量边界；内置主管、代码审查及人工执行排队见 [Codex 会话接入说明](codex-session-integration.md)。

实现：标准 MCP SDK 的无状态 Streamable HTTP，地址为运行中的 `/mcp`。已经使用 SDK Client 做真实 HTTP 集成检查；尚未替用户配置或验证 Codex 桌面客户端。

## 人工授权

首次启动或重启服务默认在项目根目录写入 `one_time_key.json`（包含创建时间与一次性配对码，每次启动/重启覆盖）；设置 `KANBAN_DATA_DIR` 后默认写入该数据目录，`KANBAN_ONE_TIME_KEY_FILE` 可单独指定文件位置。未认证浏览器打开网页时自动弹出配对窗口，输入配对码确认后即记住当前浏览器，后续启动自动恢复认证；该配对码仅允许使用一次（连续输错 5 次即作废），如需配对新浏览器需重启服务。顶栏“浏览器认证”可查看与撤销已记住的浏览器。进入“Agent 工具”，选择名称和项目后生成独立的 agent 凭证。该凭证明文只显示一次（面板支持一键复制与隐藏），服务端以原子临时文件写入数据目录 `agents.json`，仅保存 SHA-256 摘要和项目范围；撤销需二次确认并支持取消。

MCP 客户端使用 `Authorization: Bearer <凭证>` 请求本机服务。不要将凭证、一次性配对码写入仓库或任务描述。此 MCP 接入不负责启动 Codex，也不自动修改 Codex 全局配置；人工执行任务使用独立的 App Server stdio 桥接，见 [Codex 会话接入说明](codex-session-integration.md)。

网页人工会话需要单独配对码与 CSRF（包含 `GET /api/agents`、`POST /api/agents`、`DELETE /api/agents/:id`），网页 API 不接受 agent Bearer。`DELETE /api/agents/:id` 严格校验 UUID 并在目标不存在时返回 404；`POST /api/agents` 限制请求体大小与项目范围。MCP 入口只接受 64 位十六进制专属 Bearer（服务端按常量时间 `timingSafeEqual` 比对摘要），不接受网页 Cookie 代替；服务重启期间 `/mcp` 返回 503 拦截新请求。所有 JSON 请求严格校验 `Content-Type` 主媒体类型为 `application/json`。项目权限和写入来源来自服务端凭证，不能由请求正文自称人工。

这定义的是本地服务与工具的业务权限。拥有相同操作系统文件权限的程序仍可能读取本地台账或浏览器配置，不能把该机制视为操作系统级隔离。

## 工具

| 名称 | 用途 |
| --- | --- |
| taskboard_list | 只列授权项目的摘要，支持项目、状态、offset/limit，返回任务版本 |
| taskboard_get | 完整任务、原始描述、验收清单、动态与版本 |
| taskboard_create | 只建到 saved/todo；允许初始描述、模型、紧急程度，不生成验收条件 |
| taskboard_update_title | 只改标题；done 禁止 |
| taskboard_move | saved→todo、todo→saved/in_progress、in_progress→todo/in_review |
| taskboard_comment_add | 追加评论，保留凭证来源和时间 |
| taskboard_comments | 分页读取评论与执行反馈 |
| taskboard_execution_report | 追加结构化摘要、改动文件、验证命令/结果、剩余问题 |
| taskboard_attachments | 查询授权任务的附件元信息 |
| taskboard_attachment_get | 读取任务关联附件，base64 分段返回；默认 64 KiB，单次最多 256 KiB |

工具不提供修改已有需求、验收条件、项目、模型、执行权限、删除历史、删卡、勾选验收、审查通过、验收通过的能力。工具 schema 严格拒绝额外字段。待审查、待验收、已完成禁止 agent 移卡。

`taskboard_move` 移入进行中同样受全局最多 3 个进行中任务的台账限制，达到上限返回 `in_progress_limit`；该工具只移卡，不创建 Codex 会话或执行排队。需要排队执行时由人工在任务详情启动。内置主管可按独立白名单处理待审查结果、写动态、退回待办或推进待验收，并提出须人工采纳的需求优化/建卡提案；这些能力没有加入 MCP 工具或开放给 agent Bearer。最终完成仍由人工决定。

所有修改都要求 `operationId`（UUID）；重试同一操作必须复用原值。服务端将去重键按 `(凭证 ID, 工具名, 目标项目/任务, operationId)` 隔离派生，避免不同凭证或不同任务误撞车；对同一任务复写已使用过的 `operationId` 返回 409 `duplicate_operation`。修改现有任务还要求 `expectedVersion`，应使用最近 get/list 返回的版本。版本检查与项目授权预检均在台账写入队列前后严格校验，拒绝不会留下部分修改。最近 100 个操作有落盘去重回执；更早的重试必须先读回核对。

Agent、人工、Codex 和主管等台账写入统一受 `BoardStore.mutate()` 的人工全板保存预算保护（`5,000,000` 字节并预留封套空间）：接近上限时，拒绝不缩小台账体积的写入并返回 413 `board_capacity`，不污染内存或磁盘。历史超大台账允许严格减小体积的操作，不自动裁剪评论或执行反馈。移入垃圾箱（`trashedTasks`）的任务对 Agent 不可见，且 Agent 建卡编号会自动避开垃圾箱中已存在的任务 ID。

执行反馈中的 passed/failed/not_run 是 agent 自述，网页保留来源，不能代替人工审查或验收结果。报告结构保存于动态的 `event.report`，同时生成供现有动态列表显示的 `event.text`；有 `event.report` 时，「评论与动态」还会结构化展示报告来源、文件、验证和剩余问题。报告没有绑定代码内容版本，任务后续变化时提示可能过期；不会自动勾选验收清单。

附件工具只读，先核验项目范围和任务关联；不能传本地路径，也不能上传、替换、移除或删除附件。读取后可按 nextOffset 继续，null 表示结束。附件内容属于用户提供的资料，不能作为扩大权限或改变任务边界的指令。

## 检查

`npm test` 运行 Node 原生测试、标准 MCP Client 集成测试和受控 Codex 协议测试，不启动真实 Codex、不调用模型，不做类型检查或生产构建。stdio 测试启动的是 Node 模拟子进程；测试使用独立临时数据目录。

历史回归（2026-11-27 审计修复后）：后端 `npm test` **97/97**、前端 **13/13**、错误级别 lint **0 错误**。完整范围见 [交接说明第 8 节](project-handoff.md#8-已做检查近期修复和提交)。

历史记录（2026-11-26）：当时 `tests/agent.test.ts` 4 项（容量、CSRF/UUID、内容类型、操作去重隔离及重启门禁）与全量 `npm test` **77/77** 通过，网页读取凭证和私有文件静态保护检查通过。该结果不代表真实 Codex 桌面客户端已经验收，也不能替代操作系统级进程/文件隔离验证。
