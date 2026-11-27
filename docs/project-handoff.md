# Kanban 已完成功能与项目交接说明

更新日期：2026-11-27，按当前工作区核对（HEAD 为 `b0a8469`，包含未提交的本轮审计修复）。在既有优化阶段基础上，同步 Codex 生命周期、主管落盘与重置保护、人工 API 认证、统一容量保护和前端同步行为。本文用于新会话快速接手，当前回归和历史检查分列于第 8 节；历史提交不代表未提交修复已经入库。

## 1. 项目定位与当前结论

- 仓库：`E:\dsh-taskboard-dev\kanban`，独立 Git 仓库；原插件位于同级 `E:\dsh-taskboard-dev\dsh-taskboard-dev`，不在本项目修改范围内。
- 从 DSH 任务看板插件独立重写，面向个人电脑本地使用；前后端使用 TypeScript，不依赖 DSH 运行。
- 已实现可用的网页看板、本地文件台账、受限 MCP 工具、附件和项目 Git diff；网页与 agent 共享同一台账。
- 已接通 Codex App Server stdio 会话桥接；看板可在人工确认的模型、目录、审批策略和权限下创建执行记录，并保留真实线程 ID、轮次、输出和审批状态。该功能不调用 `codex exec`，也不接入 Hermes。
- 已实现全局主管抽屉、人工采纳提案、专职只读审查与自动流转保护；全局进行中/执行名额上限为 3，主管与审查不占名额，退回任务进入待办而非进行中。执行排队和冷却规则见 [codex-session-integration.md](codex-session-integration.md)。
- 当前专项测试使用受控协议连接器，覆盖服务端核验和故障边界；目标机器上的真实桌面权限回读、文件读写边界和长期断线恢复仍需按 `codex-session-integration.md` 单独验收，不能把测试夹具视为真实权限证据。

## 2. 启动与日常使用

环境：Node.js 24 或更新版本、npm；Git diff 另需本机可执行的 Git。技术栈为 React 19、Vite 7、TypeScript 5、官方 MCP SDK 和 Zod，具体版本以 `package-lock.json` 为准。

```powershell
cd E:\dsh-taskboard-dev\kanban
npm install
npm run dev
```

- 依赖已安装且未变更时直接运行 `npm run dev`；入口是 `server/main.ts`，由同一服务提供网页、人工 API 和 MCP。
- 默认监听 `127.0.0.1:5173`；服务启动或重启时默认在项目根目录生成并覆盖 `one_time_key.json`（含 `key`、`createdAt`、`used` 等字段，已加入 `.gitignore` 并禁止静态访问）。设置 `KANBAN_DATA_DIR` 后默认写入该数据目录，`KANBAN_ONE_TIME_KEY_FILE` 可进一步覆盖配对码文件位置。未认证浏览器打开网页后自动弹出配对窗口，输入该一次性配对码确认即可记住当前浏览器，关闭页面或服务重启后自动恢复认证。一次性配对码仅允许使用一次（成功后落盘 `used: true`，连续错误 5 次自动作废），如需配对新浏览器请重启服务生成新文件；请勿将该配对码写入任务、文档或 Git，也不交给 agent。
- 顶栏“浏览器认证”提供已记住浏览器列表、手动撤销以及未认证时的配对码输入。撤销会同时失效该凭证的所有会话；当前浏览器撤销后退出。顶栏“重启”保留台账和浏览器凭证并重新生成 `one_time_key.json`；启动中、执行中、等待审批、结果未知的执行会话，以及主管/审查后台任务会阻止重启。尚未开始的排队请求在关闭/重启时取消，重启后须人工重新加入。
- 可通过 `KANBAN_PORT`（1–65534）、`KANBAN_DATA_DIR` 指定端口与数据目录；Vite HMR 使用相邻的 `端口 + 1`。同一数据目录只允许一个服务实例。
- `npx vite`、`npm run preview` 只提供前端，不包含台账 API，不能用于操作任务。日常常驻使用推荐先执行 `npm run build`，再执行 `npm start`（`node server/main.ts --prod`）以生产静态模式直接托管 `dist/`，不再启动 Vite Dev 与 `port + 1` 的 HMR 端口。
- 使用流程：建立项目 → 新建任务并填写描述/清单、添加附件 → 人工启动或加入执行排队 → 执行结束由主管研判/人工送审 → 只读 Agent 或人工审查 → 人工验收。退回到待办后由人工决定是否再次加入执行排队，不自动返工。

## 3. 已完成的网页功能

| 功能 | 当前支持 |
| --- | --- |
| 六队列 | 已保存、待办、进行中、待审查、待验收、已完成；显示数量和任务卡片 |
| 新建与编辑 | 弹窗填写模型、项目、标题、紧急程度、描述、验收清单和附件；保存到已保存，或创建到待办 |
| 任务操作 | 查看详情、编辑、拖动移卡、详情状态切换、一键移入垃圾箱（卡片右上角/列表操作列/详情头部与底栏/底部悬浮拖放区）及带「撤销」的 Toast 提示；状态变化受审查/验收流程约束 |
| 垃圾箱（回收站） | 左侧边栏与看板工具栏双入口（支持拖拽卡片直接丢入）；支持搜索、按项目筛选、单条还原（原进行中并发满时自动降级还原至待办）、单条彻底删除与清空垃圾箱（均带行内二次确认） |
| 项目 | 新建/编辑项目；任务开始后锁定项目信息快照，退回待办也不解锁；Git diff 需要真实仓库根目录 |
| Codex 执行 | 表单与执行面板读取真实模型，执行面板按模型能力选择思考强度、权限和审批；查看输出、事件、审批、断线同步，支持取消排队 |
| 执行排队 | 进行中最多 3 个；退出进行中后名额与同项目新任务冷却 5 分钟；显示排队顺序、原因和倒计时，主管/审查不占名额 |
| 全局主管 | 顶栏半屏抽屉、跨项目对话、单行项目/任务聚焦与一键清除、Markdown 排版与回复复制、空态示例引导、待确认提案定位、需求优化/拆卡提案、未读提示、分区开关设置与清空二次确认、自定义快捷提示词栏、输入框旁一键新开对话与线程重置 |
| 只读审查 | 手动启动或送审时自动触发；展示结构化问题及历史报告，主管转述意见并退回待办/推进待验收，最终完成仍由人工决定 |
| 检索与展示 | 看板/列表切换；按项目、紧急程度筛选；搜索任务编号、标题、描述；按创建时间、更新时间、紧急程度排序 |
| 概览 | 展示任务总量、进行中、等待审查/验收及已完成数量 |
| 验收清单 | 最多 30 项，每项最多 200 字；详情勾选，卡片显示进度；修改条件文字后重置该项勾选状态 |
| 评论与动态 | 追加评论，查看创建、编辑、移卡、清单和审查验收记录；可单独筛选评论；展示 agent 来源与执行反馈文本，结构化报告另存于 `event.report` |
| 响应式导航 | 顶栏吸顶，下方内容滚动时仍可操作导航；桌面顶栏左侧按钮收起/展开侧栏，收起后释放看板宽度；小屏使用抽屉导航。桌面折叠状态目前只保留在本次页面内 |
| 保存反馈 | 保存期间锁定输入及详情头部编辑/移入垃圾箱按钮，显示成功/失败反馈；冲突和未知保存结果不会静默覆盖当前输入 |
| 快捷键 | `N` 新建、`Ctrl/Cmd + K` 搜索、任务弹窗 `Ctrl/Cmd + Enter` 提交、`Esc` 关闭弹窗或主管抽屉 |

### 六队列与人工审批

| 显示名称 | 状态值 | 流程含义 |
| --- | --- | --- |
| 已保存 | `saved` | 暂存想法，尚未安排 |
| 待办 | `todo` | 已安排，等待执行 |
| 进行中 | `in_progress` | 占用执行名额，最多 3 个；可提交审查，执行记录结束不自动释放卡片名额 |
| 待审查 | `in_review` | 人工或主管处理审查结果，通过进入待验收；退回进入待办 |
| 待验收 | `in_acceptance` | 人工验收通过进入已完成；退回进入待办 |
| 已完成 | `done` | 已经人工验收完成 |

人工拖放和状态下拉不能绕过审查/验收确认；待审查、待验收只能通过相应的通过或退回操作流转。退回必须填原因，通过意见选填；退回统一进入待办，不自动启动执行。验收清单未全勾选时，验收通过需要人工额外明确确认。主管可将无需代码改动且交付完整的调研/测试任务从进行中直接推入待验收，但禁止移至已完成。人工页面流程见 `moveTask`、`requestDecision`、`decideTask` 及 `TASK_DECISIONS`；MCP 与主管各有服务端白名单，修改流程时需分别核对。

## 4. 已完成的 agent 工具与边界

本节工具白名单指外部 MCP agent，区别于内置主管。入口为运行中服务的 `/mcp`，使用无状态 Streamable HTTP。人工在网页顶栏“Agent 工具”中按项目签发/撤销凭证；明文只显示一次，服务端保存摘要。人工网页配对会话与 agent Bearer 凭证分离。

| MCP 工具 | 用途 |
| --- | --- |
| `taskboard_list` / `taskboard_get` | 分页查板、按项目/状态筛选、读取完整任务及版本 |
| `taskboard_create` | 建到已保存或待办，填写初始描述、模型、紧急程度；不创建验收条件 |
| `taskboard_update_title` | 修改已有标题；已完成任务禁止修改标题 |
| `taskboard_move` | 按服务端状态白名单移卡 |
| `taskboard_comment_add` / `taskboard_comments` | 追加评论、分页读取评论与执行反馈 |
| `taskboard_execution_report` | 追加摘要、改动文件、验证命令/结果、剩余问题 |
| `taskboard_attachments` / `taskboard_attachment_get` | 查询已授权任务附件、分段读取 base64 内容 |

- agent 移卡仅允许：`saved → todo`、`todo → saved / in_progress`、`in_progress → todo / in_review`。待审查、待验收、已完成不允许 agent 移卡。
- 不提供修改已有描述、验收条件、项目、模型、执行权限、历史记录的工具；不提供删卡、附件写入/删除、勾选验收、审查通过或验收通过工具。
- 所有写入要求 `operationId`；重试同一操作必须复用。修改已有任务还要求 `expectedVersion`；项目范围、版本、字段和状态由服务端核验，额外字段会被拒绝。
- 结构化验证结果 `passed / failed / not_run` 是 agent 自述，不能代替人工验收。业务凭证隔离不等于操作系统文件权限隔离。
- 不自动修改 Codex 全局配置；App Server 返回的线程、模型、目录、审批和 sandbox 权限必须与请求一致，否则不发送任务消息。接入细节见 [codex-session-integration.md](codex-session-integration.md)。

### 内置主管与审查边界

- 默认开启执行结束自动研判；自动拉起代码审查默认关闭；主管/审查模型均为 `default`；返工提醒阈值为 2 次。关闭执行结束自动研判不禁用手动对话或审查完成闭环，自动审查由独立开关控制。
- 主管与审查请求只读、禁用网络、禁止提权，核验返回配置，不修改代码、不启动执行或自动返工；代码审查只出报告，主管可写动态及按白名单移卡，最终 `done` 由人工决定。
- 优化描述/清单或创建任务仅生成提案，人工采纳后生效；采纳/忽略串行处理，提案 ID 用于台账去重。同一任务审查在首次异步操作前占位防重。
- 自动移卡/评论绑定本轮任务、版本、状态和最新执行/审查记录；过期结果保留并提醒人工。含 `blocker`/`major` 的 `pass` 报告强制改为需修改。主管转述返工清单并退回待办或推入待验收。
- 开启自动审查后覆盖执行结果送审、主管对话送审、人工页面送审；不补扫已有待审查任务。主管或审查在途时拒绝页面重启，服务关闭主动取消只读等待。
- 主管状态串行落盘成功后才替换内存并通知页面；写盘失败保留此前状态。新入队对话、后台作业和正在处理的轮次共同阻止重置/重启，避免清空后被迟到结果写回。

## 5. 附件与 Git diff

- 附件：支持 PNG/JPEG/WebP/GIF、PDF、TXT/MD/LOG、CSV/JSON、DOC/DOCX/XLS/XLSX/PPT/PPTX、ZIP；每任务最多 10 个，单文件最多 20 MiB。
- 新建/编辑时上传，保存任务后关联；详情可预览图片、下载文件。文件按随机 ID 存储，普通文件强制下载，基础文件签名检查不代表病毒扫描。
- 移除附件并保存只解除关联；垃圾箱页提供孤立附件统计与一键回收（`GET /api/uploads/orphans`、`POST /api/uploads/orphans/sweep`，受 24 小时宽限期保护且跳过活跃/垃圾箱引用）。agent 附件工具只读且受项目和任务关联限制。详见 [attachments.md](attachments.md)。
- Git：任务详情打开“查看项目 Git diff”，显示分支、HEAD，区分已暂存、未暂存、未跟踪文件，提供增删统计、单文件文本差异及刷新。
- **已支持轻量级任务执行基线**：首次通过 Codex 启动执行时自动记录工作区脏文件指纹快照（续聊继承），Diff 面板支持「仅本任务变动 / 全部工作区」切换，主管研判与代码审查 Prompt 按基线将「本任务新增/续改」与「启动前原有未提交文件」分组隔离；`git worktree` 物理隔离留作后期进阶功能。不提供 Git MCP 工具，不执行暂存、回滚、提交、合并。
- Git 命令固定参数、不开 shell，禁用外部 diff/textconv 等转换；校验仓库根目录和文件来源，拒绝路径越界、Git 元数据及链接旁路。
- 最多展示 500 个文件；单文件最多 128 KiB / 2000 行，超限明确提示；二进制不作普通文本预览，子模块不展开。详见 [git-diff.md](git-diff.md)。

## 6. 数据、接口与保护机制

- 默认数据目录 `.kanban/`：`board.json` 保存项目/活跃任务/垃圾箱任务（`trashedTasks`）/版本/操作回执；`agents.json` 保存 agent 凭证摘要和授权项目；`browsers.json` 保存浏览器凭证摘要、名称与创建时间；`uploads/` 保存附件；`codex-runs/runs/<runId>.json` 按单次运行分片保存执行/排队记录、需求快照、输出和权限核对信息（兼容旧版 `runs.json` 自动迁移，默认留存最近 200 条终结记录）；`supervisor/state.json` 保存主管配置、线程、消息/提案、审查报告、未读数和返工计数。冷却计时仅在内存，重启不恢复。备份前停止对应服务，再复制整个数据目录。浏览器明文凭证保存在对应来源 localStorage，清除后须重新配对。
- 垃圾箱隔离与保护：`trashedTasks` 独立于活跃 `tasks`，移入后立即释放进行中并发名额，且对 MCP Agent 和内置主管不可见；有排队/执行/待审批/结果未知 Codex 会话的任务禁止移入垃圾箱（409 `codex_active_task`）；已锁定项目的任务移入垃圾箱再还原仍不可篡改项目快照；新建任务编号（人工/Agent/主管）自动避开垃圾箱中的既有 ID，附件元信息校验同步覆盖 `trashedTasks`。
- 台账串行写入，临时文件落盘后原子替换；全板网页保存检查看板 `revision`，细粒度网页操作和 agent 检查任务 `version`；最近 100 个操作保留去重回执。`BoardStore.mutate()` 对所有写入方统一实施人工保存 5,000,000 字节请求预算保护（预留封套空间，接近上限时拒绝不缩小体积的写入，原子返回 413 `board_capacity`）；历史超大台账仍可读取及执行严格缩小体积的操作，不自动截断动态。
- 网页接入 `GET /api/events` SSE 实时推送（辅以低频兜底同步，撤销凭证或服务重启立即断开）。高频任务写操作使用任务级细粒度 API：清单勾选、新增评论、状态流转/审查验收和移入垃圾箱按任务 `expectedVersion` 乐观锁及 `operationId` 幂等；还原垃圾箱只接收 `operationId`，按当前垃圾箱记录串行恢复。不同任务的这些操作不依赖全板版本；保存失败不更新成功状态，未知结果先核对落盘回执，仍不能确认则暂停本页写入；其他页面删除任务时保留详情草稿供复制。
- 新建/编辑任务、项目增改、垃圾箱彻底删除/清空仍走全量 `PUT /api/board`，需要全板版本一致。已有任务（含垃圾箱中任务）通过全量保存改变状态时，与细粒度普通移卡共用 `assertOrdinaryTaskMove`，不能绕过审查/验收确认接口；新建任务可从六列入口指定初始状态，旧台账导入也有独立规则。
- 页面隐藏时暂停看板/队列、主管、执行和审查的定时轮询，恢复可见时补同步；执行/审查仅当前详情页签定时轮询。非活动页签仍挂载，页面可见时保留首次摘要及相关 SSE 同步；隐藏页面不关闭 SSE。EventSource 的 CLOSED 状态按 1、2、4、8、16、30 秒退避重建，CONNECTING 保留浏览器原生重试；普通 API 在 401/明确的 CSRF 403 时最多恢复会话并重试一次。错误边界提供渲染异常后的重新加载入口。
- 新服务以空任务列表开始，保留预设项目；`createDemoBoard()` 中的演示任务不代表已经写入真实台账。`loadBoard()`/旧存储兼容代码也不代表当前网页仍以 localStorage 为主存储。
- 旧 localStorage 键为 `kanban-web-board-v1`；在原浏览器、原来源可显式导入空台账，不自动导入，不删除原数据，禁止覆盖已有服务台账。
- 服务仅监听本机并校验 Host/Origin。配对及会话恢复之后的人工 API 默认要求会话 Cookie 和 `X-Kanban-CSRF`，包括 Git、执行/审查历史、队列和孤立附件统计等 JSON GET；仅 GET `/api/events`、GET/HEAD `/api/uploads/:UUID` 与 `/api/tasks/:taskId/attachments/:UUID` 的导航免 CSRF，仍校验会话。MCP 要求 64 位十六进制专属 Bearer（常量时间比对摘要，服务重启期间 `/mcp` 返回 503）。首次配对通过 `POST /api/pairing` 校验一次性配对码（单次有效，连续 5 次错误作废）；`/api/session` 必须提供有效浏览器凭证，不能只凭 Cookie 恢复。临时会话 12 小时，浏览器凭证持续有效至撤销。配对码文件及数据目录均受静态路径保护。
- 台账损坏时停止启动以避免覆盖。异常死进程锁可恢复；损坏 `service.lock` 或残留 `recovery.lock` 须先确认服务已停止再备份处理，不在运行中删锁。
- 人工 API：`/api/pairing`、`/api/session`、`/api/browsers` 及撤销路径、`/api/restart`、`/api/board`、`/api/import`、`/api/agents`、`/api/uploads`、任务附件下载路径、`/api/projects/:id/git`、`/api/projects/:id/codex/models`、`/api/tasks/:id/codex/runs` 及执行记录的停止/同步/审批路径；精确方法、字段与检查见 `server/http.ts`。
- 新增人工 API：GET `/api/codex/models`、`/api/codex/queue`；主管状态/配置/对话/已读/重置及提案采纳/忽略路径；GET/POST `/api/tasks/:id/reviews`。具体路径与操作见 [会话及主管说明](codex-session-integration.md#全局主管助手与只读审查)。

## 7. 修改时先看哪些代码

| 文件 | 职责/修改入口 |
| --- | --- |
| `src/data.ts` | 状态/模型/限制常量、Project/Task/TrashedTask/BoardData、`hasTaskId`、`validateBoard`、旧数据兼容 |
| `src/App.tsx`、`src/components/*`、`src/hooks/*` | 页面骨架编排、任务表单/详情/卡片/看板/列表/垃圾箱/侧栏独立组件、`useBoardWorkspace` 与快捷键 Hook |
| `src/styles.css`、`src/styles/*` | 按原层叠顺序拆分的 7 个样式模块（tokens、layout、board、task-modals、codex、supervisor、review-and-trash） |
| `src/api.ts`、`src/api-response.ts`、`src/sse.ts` | 配对、会话、全板/细粒度网页请求、响应异常提示与共享 SSE 客户端 |
| `src/hooks/usePageVisible.ts`、`src/components/ErrorBoundary.tsx` | 页面可见性与轮询暂停、渲染异常恢复入口 |
| `src/BrowserSettings.tsx`、`server/browsers.ts`、`server/one-time-key.ts` | 自动弹窗一次性配对、已记住浏览器撤销、常量时间凭证摘要校验与 `one_time_key.json` 持久化 |
| `src/AgentSettings.tsx`、`src/Attachments.tsx` | 凭证授权面板、附件上传/预览/下载 |
| `src/GitDiff.tsx`、`src/git-types.ts` | Git diff 弹窗与前后端共享类型 |
| `server/main.ts`、`server/web.ts`、`server/fs-atomic.ts` | 本地服务入口、Vite 开发/生产静态托管双模式、敏感路径保护、统一原子落盘与路径安全工具 |
| `server/http.ts`、`server/task-routes.ts` | HTTP 路由、SSE `/api/events`、任务级细粒度写 API、人工认证、CSRF、MCP 分流 |
| `server/store.ts` | BoardStore：锁、串行队列、版本检查、原子落盘、去重、进行中上限与变更监听 |
| `server/agents.ts`、`server/mcp.ts` | 凭证管理、工具 schema、项目/字段/状态限制及 MCP 传输 |
| `server/attachments.ts`、`server/git.ts` | 附件存储/增量校验/下载，Git 只读命令及路径限制 |
| `src/CodexPanel.tsx`、`src/codex-types.ts` | Codex 执行面板、真实模型、权限、执行记录与排队信息 |
| `src/SupervisorDrawer.tsx`、`src/ReviewPanel.tsx`、`src/supervisor-types.ts` | 主管抽屉、提案/配置交互、审查面板及共享类型 |
| `server/codex.ts`、`server/codex-rpc.ts` | 执行/排队生命周期、名额与冷却、权限核对、审批、分片落盘与留存裁剪、App Server stdio 传输 |
| `server/supervisor.ts`、`server/supervisor/*`、`tests/supervisor.test.ts` | 主管/审查模块化实现（schemas、prompts、context-sync、rpc-runner、service）及专项回归 |

数据链路：网页组件 → `src/api.ts` → `server/http.ts` → `BoardStore`；MCP 客户端 → `/mcp` → 凭证验证 → `handleMcp` → `executeAgentTool` → 同一个 `BoardStore`。附件正文和 Git diff 另由对应模块按授权读取。

执行链路：`CodexPanel` → 人工 Codex API → `CodexService` 即时启动/排队派发 → `CodexRpc` → 本机 App Server。首次消息包含标题、描述和验收条件，可勾选附带最近人工评论和文本附件正文，发送前可预览服务端生成的完整提示词；续聊发送人工补充消息。表单与执行面板读取真实模型，执行面板选择模型支持的思考强度；续聊沿用模型、思考强度、权限及目录。发送前核对实际配置、再次核对任务版本，再将待办切为进行中；发送前失败仅在版本仍匹配时回退本次启动造成的状态和动态，项目快照可能仍保留锁定，结果未知时不自动重发。断连清理连接与审批，保留历史同步入口。执行完成回调 → `SupervisorService` 校验本轮快照 → 主管研判并移卡/提醒 → 可选只读审查 → 主管转述结论 → 人工最终验收。关闭执行结束自动研判后需人工送审；排队仅执行此前人工确认的请求，不自动创建返工执行。

## 8. 已做检查、近期修复和提交

### 本轮审计修复回归（2026-11-27，含未提交改动）

- 文档更新前已完成的回归：后端 `npm test` **97/97**、前端 `npm run test:ui` **13/13**（2 个测试文件）、`npm run lint` **0 错误**（75 个文件），`git diff --check` 通过；审计修复已经独立只读复审。
- 覆盖 Codex 启动失败/断连清理、冷却去重、主管写盘失败与重置竞态、默认 JSON CSRF、全板移卡流程和统一容量保护，以及前端后台轮询、复制线程、保存禁用和错误边界等回归。
- 本轮未运行类型检查或生产构建，也未重做浏览器、真实 Codex 权限及真实模型闭环验收。此次文档同步沿用上述已完成回归，仅另做文档一致性与差异检查。`npm run lint` 只报告错误，不能据此认定警告已经清零。

### 历史优化阶段检查（2026-11-27，原记录基线 `06d5e9f`）

以下是此前阶段的检查记录，不代表本轮审计修复后重新执行了类型检查或构建。

- 全量后端测试 `npm test`：**87 项全部通过、0 失败**（在 P0/P1 84 项基础上，新增任务级轻量 Git 基线分组与审查 Prompt 测试、孤立附件 24 小时宽限期回收与 HTTP CSRF 测试、Codex 上下文勾选与提示词预览一致性测试）。
- 全量前端冒烟测试 `npm run test:ui`：**6 项全部通过、0 失败**（覆盖安全 GFM Markdown 渲染与 XSS 拦截、`TaskForm`、`TaskDecisionForm`、`BoardView`、`TrashView` 孤立附件清理，以及 `App` 配对解锁与视图切换）。
- 代码规范与构建：`npm run lint`（Biome 检查 72 文件，0 错误）、`npm run typecheck`（覆盖 `src/`、`tests-ui/`、`server/`、`tests/`）与 `npm run build` 全部通过。

### 历史检查记录（不代表当前运行状态）

- 2026-11-26（基线 `4e8a3fd` + 垃圾箱功能）：全量 `npm test` **77 项全部通过、0 失败**，`npm run build` 通过；完成主管抽屉与垃圾箱浏览器端到端验收。真实 Codex 桌面权限与真实模型闭环仍待目标机器单独验收。

- 2026-11-25（基线 `0664720`）：全量 `npm test` 66 项中 64 项通过、2 项失败（`tests/agent.test.ts` 容量保护与一次全量下主管自动送审断言）；`board_capacity` 已在 `4e8a3fd` 修复并通过。
- 浏览器认证与服务重启回归（2026-11-24）：`npm test` 共 41 项，39 项通过、2 项失败；Codex 专项 13 项通过。新增浏览器认证、Windows 确认回退和服务重启测试通过，覆盖摘要落盘、保存失败、重启恢复、会话撤销、配对地址恢复、请求边界、活动会话保护和真实服务进程重启。
- 此前 31 项中 28 项通过、3 项失败的测试已随 `92b8b7b` 提交；其后网页读取凭证及静态访问检查已通过。2026-11-25 一次性配对码改造后的记录为 50 项中 49 项通过、1 项容量保护失败。

### 关键边界当前状态与历史操作记录

下表按当前工作区汇总；其后的浏览器操作记录保留原实施阶段范围。

| 检查 | 当前结果与影响 | 代码入口 |
| --- | --- | --- |
| 全部来源的累积写入容量 | 已修复并通过：`BoardStore.mutate` 统一按人工 `PUT /api/board` 5,000,000 字节预算保护，拒绝超限增长并允许严格缩小体积，返回 413 `board_capacity` | `tests/agent.test.ts`；`tests/board.test.ts`；`server/store.ts` |
| Agent 管理与 MCP 鉴权边界 | 已通过：`GET /api/agents` 补齐 CSRF、`DELETE` 严格 UUID/404、`timingSafeEqual` Bearer 校验、`operationId` 跨凭证/任务/工具隔离、`/mcp` 重启门禁、`Content-Type` 严格解析 | `tests/agent.test.ts`；`server/http.ts`；`server/agents.ts` |
| 网页读取凭证校验 | 已通过：只有 Cookie 请求 `/api/session` 返回 401，GET `/api/board` 缺少 CSRF 返回 403；有效浏览器凭证可恢复会话 | `tests/board.test.ts`、`tests/browsers.test.ts`；`server/http.ts` |
| 私有文件静态访问 | 已通过：`server/web.ts` 现同时校验 `/@fs/`、/@id/ 与 `one_time_key.json` 私有文件，临时 junction 目录与 `one_time_key.json` 均返回 403 | `tests/web.test.ts`；`server/web.ts` |

- 历史浏览器检查：独立测试数据的建卡、刷新恢复、清单/评论/审查验收、附件上传预览下载、Git diff，以及原页面配对恢复、桌面折叠/键盘展开与小屏抽屉。具体证据及未覆盖项见 [implementation-queue.md](implementation-queue.md)；本轮未重做浏览器验收。
- 此前已修复：旧纯 Vite 服务把 `/api/session` 回退为 HTML，导致 `Unexpected token '<'`；正确入口为 `npm run dev`，现在对非 JSON/损坏 JSON 提供明确提示。浏览器认证支持自动恢复，401 或明确的 CSRF 403 最多恢复重试一次，避免跨标签共享 Cookie 更新后持续失败。
- 本轮审计和文档同步未运行类型检查或生产构建。`npm test` 是测试命令；`npm run build` 同时执行类型检查与 Vite 构建，须用户明确要求后执行。

以下浏览器与常驻服务记录来自此前实施阶段，不是本次复测结果；其中 Windows 原生确认和配对地址恢复流程已被 `3730619` 的 `one_time_key.json` 配对码弹窗替代。

- 当时以独立数据目录实测首次配对、新开普通地址、服务重启恢复、重新配对后旧标签恢复、已认证获取地址、撤销当前/其他凭证、撤销后刷新保持未认证及未认证重新输出地址。网页点击“在本机确认配对”后进入验证码等待状态；当时工具环境未提供可操作的原生 Windows 确认窗口，等待超时后浏览器保持未认证且测试目录未写入凭证，因此没有把弹窗流程记为真实成功。当时只读复查未发现新的阻塞问题；未验证真实 Codex 权限。
- 当时服务重启定向检查通过：重启接口校验人工会话、来源、CSRF、参数和活动会话；真实服务重启后更换进程、释放端口并保留台账与浏览器凭证。当时 `5173` 服务已切换到对应实现，首页返回 200，启动错误日志为空。
- 当时服务启动检查：初次启动因旧 `service.lock` 的 PID 被微信进程复用而拒绝。确认没有对应看板服务后，将旧锁备份到忽略的 `.preview/` 再启动，未结束其他程序。锁只检查 PID 是否存活，不核验进程身份；遇到同类情况先核对服务和锁，再备份处理。
- 当时还确认旧后台未重启会导致“新页面、旧接口”，刷新无法解决；切换后 `node server/main.ts` 正常监听本机 5173，首页返回 200，启动错误日志为空，台账 `board.json` 的 SHA-256 与切换前一致；当时未执行真实模型任务。
- 主要提交：`6cf0f10` 本地台账；`c899e41` MCP；`0c68ccc` 附件；`67ad206` Codex 阻塞说明；`bb1de03` Git diff；`249152f` 接口报错；`ebfda28` 侧栏折叠；`2d5d052` Codex App Server 会话；`6efc5e7` 浏览器持久认证；`d737d46` Windows 确认与服务重启；`45792bf` 项目编辑/快照锁定；`3730619` 一次性配对码/真实模型；`030f391` 空 writableRoots 兼容；`3b78ec6` / `610391b` 主管与审查后端/前端；`e1b2fd7` 审查问题加固；`0664720` 并发名额、排队、冷却与退回待办；`979cc2f` 主管抽屉排版与交互优化；`4e8a3fd` Agent 工具安全加固。

## 9. 未完成事项与下次接手约定

- K-001、K-002、K-003、K-004、K-005 已有代码实现；K-004 的真实桌面权限回读和读写边界仍需目标机器验收。历史核验见 [codex-session-integration.md](codex-session-integration.md)。
- 未实现（后期进阶）：基于 `git worktree` 的同项目物理隔离并行执行、Git 写操作；Codex 真实权限验证未完成前，不要把受控连接器测试当作生产权限证明。
- 主管/审查/排队的真实模型闭环仍待目标机器按真实 Codex 环境验收。
- Windows 子进程树终止、关闭硬超时、stderr 保留、服务锁 PID 身份核验仍待改进；全量保存接口、任务编号前端生成、现存 lint 警告及更广的前端测试覆盖仍是工程债务。任务描述/评论当前按纯文本展示，执行反馈展示 `event.text`，没有独立的结构化报告视图；安全 GFM Markdown 用于主管消息，不应将这些建议写成已完成功能。
- 仅在 `kanban` 仓库按本次需求修改，先读相关代码；保留用户数据和未提交改动，不顺手重构。业务变化后同步更新本文与相关专题文档。
- 仅在用户明确要求时执行 Git 提交，不自动 push；依赖、`.kanban/`、`.preview/`、缓存、密钥和构建产物不提交。详细忽略规则见 `.gitignore`；没有明确指令不执行编译/构建。

新会话可直接使用：**“请先阅读 `kanban/docs/project-handoff.md` 和适用的 AGENTS.md，再核对 Git 状态及本次涉及的源码。保持现有人工/agent 边界；会话桥接使用 App Server stdio，不调用 `codex exec` 执行任务，不自动编译构建。本次需要修改：……”**
