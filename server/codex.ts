import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, join, normalize, resolve } from 'node:path'
import { realpath, stat } from 'node:fs/promises'
import { z } from 'zod'
import { BoardError, type BoardStore } from './store.ts'
import { CodexRpc, type CodexConnection, type CodexConnector, type RpcMessage } from './codex-rpc.ts'
import type { CodexModel, CodexRun, CodexStart } from '../src/codex-types.ts'
import { taskProject } from '../src/data.ts'

export const codexStartSchema = z.object({
  operationId: z.uuid(), expectedVersion: z.number().int().positive(), model: z.string().trim().min(1).max(200),
  permission: z.enum(['read-only', 'workspace-write', 'danger-full-access']), approval: z.enum(['never', 'on-request']),
  fullAccessConfirmed: z.boolean(), parentRunId: z.uuid().optional(), message: z.string().trim().min(1).max(10_000).optional(),
}).strict()
const active = (run: CodexRun) => ['starting', 'running', 'waiting_approval', 'disconnected'].includes(run.status)
const samePath = (a: string, b: string) => process.platform === 'win32' ? normalize(a).toLowerCase() === normalize(b).toLowerCase() : normalize(a) === normalize(b)
const messageText = (error: unknown) => error instanceof Error ? error.message.slice(0, 2000) : 'Codex 操作失败。'
const MAX_OUTPUT = 64_000
const MODEL_CACHE_TTL = 5 * 60_000
type StoredRun = CodexRun & { fingerprint: string; priorTurnIds?: string[] }

export class CodexService {
  private runs = new Map<string, StoredRun>()
  private connections = new Map<string, CodexConnection>()
  private approvals = new Map<string, { runId: string; rpcId: number | string; method: string }>()
  private modelCache = new Map<string, { models: CodexModel[]; expiresAt: number }>()
  private modelInFlight = new Map<string, Promise<CodexModel[]>>()
  private queue: Promise<unknown> = Promise.resolve()
  private jobs = new Set<Promise<void>>()
  private closing = false
  private directory: string
  private board: BoardStore
  private connect: CodexConnector
  private onRunFinished?: (run: CodexRun) => void
  private constructor(directory: string, board: BoardStore, connect: CodexConnector) { this.directory = directory; this.board = board; this.connect = connect }

  setOnRunFinished(handler?: (run: CodexRun) => void) {
    this.onRunFinished = handler
  }

  private notifyRunFinished(run: StoredRun) {
    if (!this.onRunFinished) return
    const { fingerprint: _, priorTurnIds: __, ...publicRun } = structuredClone(run)
    try { this.onRunFinished(publicRun) }
    catch (error) { console.error('Codex 完成回调执行失败：', messageText(error)) }
  }

  static async open(directory: string, board: BoardStore, connect: CodexConnector = CodexRpc.connect) {
    const service = new CodexService(join(directory, 'codex-runs'), board, connect)
    await mkdir(service.directory, { recursive: true })
    let records: StoredRun[] = []
    try {
      const raw = JSON.parse(await readFile(join(service.directory, 'runs.json'), 'utf8'))
      const schema = z.object({ id: z.uuid(), taskId: z.string(), projectId: z.string(), taskVersion: z.number().int().positive(), title: z.string(), cwd: z.string(), fingerprint: z.string(),
        createdAt: z.number(), updatedAt: z.number(), requested: z.object({ model: z.string(), permission: z.enum(['read-only', 'workspace-write', 'danger-full-access']), approval: z.enum(['never', 'on-request']) }),
        prompt: z.string(), output: z.string(), truncated: z.boolean(), events: z.array(z.object({ time: z.number(), text: z.string() })), pendingApprovals: z.array(z.object({ id: z.uuid(), method: z.string(), details: z.string() })),
        status: z.enum(['starting', 'running', 'waiting_approval', 'completed', 'failed', 'interrupted', 'disconnected']), priorTurnIds: z.array(z.string()).optional(), threadId: z.string().optional(), turnId: z.string().optional(),
      }).passthrough()
      if (!z.array(schema).safeParse(raw).success || new Set(raw.map((run: StoredRun) => run.id)).size !== raw.length) throw new Error('invalid records')
      records = raw
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Codex 执行记录损坏，已停止启动以避免覆盖。', { cause: error }) }
    let recovered = false
    for (const run of records) {
      if (run.status === 'starting') { run.status = 'failed'; run.pendingApprovals = []; run.error = '服务在启动阶段关闭，任务消息未发送；可以重新启动。'; recovered = true }
      else if (active(run)) { run.status = 'disconnected'; run.pendingApprovals = []; run.error = '服务已重启。请同步历史；不会自动恢复或重发消息。'; recovered = true }
      service.runs.set(run.id, run)
    }
    if (recovered && records[0]) await service.save(records[0])
    return service
  }

  private serial<T>(action: () => Promise<T>): Promise<T> {
    const result = this.queue.then(action)
    this.queue = result.catch(() => undefined)
    return result
  }
  private async save(run: StoredRun) {
    const records = [...this.runs.values()].filter((entry) => entry.id !== run.id).concat(run)
    const temporary = join(this.directory, `${randomUUID()}.tmp`)
    try {
      const file = await open(temporary, 'wx', 0o600)
      try { await file.writeFile(JSON.stringify(records)); await file.sync() } finally { await file.close() }
      await rename(temporary, join(this.directory, 'runs.json'))
      this.runs.set(run.id, run)
    } finally { await unlink(temporary).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error }) }
  }
  private get(id: string) {
    const run = this.runs.get(id)
    if (!run) throw new BoardError(404, 'codex_run', '执行记录不存在。')
    return structuredClone(run)
  }
  list(taskId: string): CodexRun[] {
    return [...this.runs.values()].filter((run) => run.taskId === taskId).sort((a, b) => b.createdAt - a.createdAt).map((run) => {
      const { fingerprint: _, priorTurnIds: __, ...publicRun } = structuredClone(run)
      return publicRun
    })
  }
  listAll(): CodexRun[] {
    return [...this.runs.values()].sort((a, b) => b.createdAt - a.createdAt).map((run) => {
      const { fingerprint: _, priorTurnIds: __, ...publicRun } = structuredClone(run)
      return publicRun
    })
  }
  prepareRestart() {
    return this.serial(async () => {
      if ([...this.runs.values()].some(active)) throw new BoardError(409, 'codex_active', '存在正在执行、等待审批或结果未知的 Codex 会话，请先停止或同步历史后再重启。')
      this.closing = true
    })
  }
  cancelRestart() {
    return this.serial(async () => {
      this.closing = false
    })
  }
  assertBoardMutation(current: import('../src/data.ts').BoardData, next: import('../src/data.ts').BoardData) {
    const removed = current.tasks.filter((task) => !next.tasks.some((candidate) => candidate.id === task.id))
    if (removed.some((task) => [...this.runs.values()].some((run) => run.taskId === task.id && active(run)))) {
      throw new BoardError(409, 'codex_active_task', '任务有正在执行、等待审批或结果未知的 Codex 会话，请先停止或同步历史后再删除。')
    }
  }
  private change(id: string, update: (run: StoredRun) => void) {
    return this.serial(async () => { const run = this.get(id); update(run); run.updatedAt = Date.now(); await this.save(run); return run })
  }
  private track(job: Promise<void>) {
    this.jobs.add(job)
    void job.catch((error) => console.error('Codex 执行记录保存失败：', messageText(error))).finally(() => this.jobs.delete(job))
  }
  private event(run: CodexRun, text: string) { run.events = [...run.events, { time: Date.now(), text: text.slice(0, 4000) }].slice(-100) }

  private async fetchModels(cwd: string, refresh = false): Promise<CodexModel[]> {
    const cacheKey = process.platform === 'win32' ? normalize(cwd).toLowerCase() : normalize(cwd)
    if (!refresh) {
      const cached = this.modelCache.get(cacheKey)
      if (cached && cached.expiresAt > Date.now()) return structuredClone(cached.models)
      const pending = this.modelInFlight.get(cacheKey)
      if (pending) return pending.then((list) => structuredClone(list))
    }
    const request = (async () => {
      let rpc: CodexConnection | undefined
      rpc = await this.connect(cwd, (message) => { if (message.id !== undefined) rpc?.reject(message.id) }, () => {})
      try {
        const result = await rpc.request('model/list', { limit: 100, includeHidden: false })
        if (!Array.isArray(result.data)) throw new Error('Codex 模型列表无效。')
        const list: CodexModel[] = result.data
          .filter((entry: any) => typeof entry.model === 'string' && entry.model && typeof entry.displayName === 'string')
          .map((entry: any) => ({ id: entry.model, name: entry.displayName, isDefault: entry.isDefault === true }))
        this.modelCache.set(cacheKey, { models: list, expiresAt: Date.now() + MODEL_CACHE_TTL })
        return list
      } finally { await rpc.close() }
    })()
    if (!refresh) this.modelInFlight.set(cacheKey, request)
    try { return structuredClone(await request) }
    finally { if (this.modelInFlight.get(cacheKey) === request) this.modelInFlight.delete(cacheKey) }
  }

  async models(projectId: string, taskId?: string, refresh = false): Promise<CodexModel[]> {
    const board = this.board.snapshot()
    const task = taskId === undefined ? undefined : board.tasks.find((entry) => entry.id === taskId && entry.projectId === projectId)
    if (taskId !== undefined && !task) throw new BoardError(404, 'task', '任务不存在或不属于此项目。')
    const project = task ? taskProject(task, board.projects) : board.projects.find((entry) => entry.id === projectId)
    if (!project) throw new BoardError(404, 'project', '项目不存在。')
    const cwd = await this.projectPath(project.path)
    return this.fetchModels(cwd, refresh)
  }

  async availableModels(options: { projectId?: string; taskId?: string; refresh?: boolean } = {}): Promise<CodexModel[]> {
    const { projectId, taskId, refresh = false } = options
    let cwd: string
    if (projectId !== undefined) {
      const board = this.board.snapshot()
      const task = taskId === undefined ? undefined : board.tasks.find((entry) => entry.id === taskId && entry.projectId === projectId)
      if (taskId !== undefined && !task) throw new BoardError(404, 'task', '任务不存在或不属于此项目。')
      const project = task ? taskProject(task, board.projects) : board.projects.find((entry) => entry.id === projectId)
      if (!project) throw new BoardError(404, 'project', '项目不存在。')
      cwd = project.path ? await this.projectPath(project.path) : await realpath(this.directory)
    } else {
      cwd = await realpath(this.directory)
    }
    return this.fetchModels(cwd, refresh)
  }
  private async projectPath(path: string) {
    if (!isAbsolute(path) || dirname(resolve(path)) === resolve(path)) throw new BoardError(400, 'codex_path', '请选择已有项目的绝对目录，不允许使用磁盘根目录。')
    let canonical: string
    try { canonical = await realpath(path); if (!(await stat(canonical)).isDirectory()) throw new Error() }
    catch { throw new BoardError(400, 'codex_path', '项目目录不存在或不可访问。') }
    if (!samePath(canonical, resolve(path))) throw new BoardError(400, 'codex_path', '项目路径包含链接或 junction，请使用真实目录。')
    return canonical
  }

  async start(taskId: string, input: unknown): Promise<CodexRun> {
    const parsed = codexStartSchema.safeParse(input)
    if (!parsed.success) throw new BoardError(400, 'codex_input', '执行参数无效，请刷新任务后重试。')
    const args = parsed.data
    if (args.permission === 'danger-full-access' && !args.fullAccessConfirmed) throw new BoardError(400, 'codex_full_access', '全权限必须由人工单独明确确认。')
    const fingerprint = createHash('sha256').update(JSON.stringify({ taskId, ...args })).digest('hex')
    const run = await this.serial(async () => {
      if (this.closing) throw new BoardError(503, 'closed', '服务正在关闭。')
      if (this.runs.has(args.operationId)) {
        const previous = this.get(args.operationId)
        if (previous.fingerprint !== fingerprint) throw new BoardError(409, 'codex_operation', '同一操作标识不能用于不同执行请求。')
        return previous
      }
      const board = this.board.snapshot()
      const task = board.tasks.find((entry) => entry.id === taskId)
      if (!task) throw new BoardError(404, 'task', '任务不存在。')
      if (task.version !== args.expectedVersion) throw new BoardError(409, 'conflict', '任务已更新，请刷新后确认最新内容。')
      if (!['todo', 'in_progress'].includes(task.status)) throw new BoardError(409, 'codex_status', '仅待办或进行中的任务可启动执行。')
      const project = taskProject(task, board.projects)!
      const cwd = await this.projectPath(project.path)
      if ([...this.runs.values()].some((entry) => active(entry) && samePath(entry.cwd, cwd))) throw new BoardError(409, 'codex_busy', '同一项目已有执行或结果未知的会话，请先停止或同步历史。')
      const parent = args.parentRunId ? this.get(args.parentRunId) : undefined
      if (parent && (parent.taskId !== taskId || !parent.threadId || active(parent) || !samePath(parent.cwd, cwd) || JSON.stringify(parent.requested) !== JSON.stringify({ model: args.model, permission: args.permission, approval: args.approval }))) throw new BoardError(409, 'codex_resume', '继续会话必须使用同一任务、目录、模型和权限，且上一轮已结束。')
      if (!!parent !== !!args.message) throw new BoardError(400, 'codex_message', '继续会话需要补充消息；首次执行使用任务需求快照。')
      const prompt = parent ? args.message! : [
        `请处理 Kanban 任务 ${task.id}：${task.title}`, `项目目录：${cwd}`, '\n任务需求：', task.description || '未填写。',
        '\n验收条件：', ...task.checklist.map((item, index) => `${index + 1}. ${item.text}`),
        '\n执行边界：仅围绕当前任务需求与验收条件开展工作，遵守所在项目自身的代码规范与约定。不要修改看板的原始需求、验收条件或执行权限，不要代替人工审查/验收或将任务标记为已完成。未经用户明确说明，不要执行 Git 提交、推送等操作。完成后简要说明改动内容、验证结果与剩余问题。',
        task.attachments?.length ? '\n本任务有附件，本次未自动传入文件正文；若需求依赖附件，请先向用户索取，不能假装已读取。' : '',
      ].filter(Boolean).join('\n')
      const now = Date.now()
      const record: StoredRun = { id: args.operationId, fingerprint, taskId, projectId: project.id, taskVersion: task.version!, title: task.title, cwd,
        createdAt: now, updatedAt: now, status: 'starting', requested: { model: args.model, permission: args.permission, approval: args.approval },
        parentRunId: parent?.id, threadId: parent?.threadId, prompt, output: '', truncated: false, events: [], pendingApprovals: [] }
      await this.save(record)
      this.track(this.launch(record.id, args))
      return record
    })
    const { fingerprint: _, ...publicRun } = run
    return publicRun
  }

  private async launch(id: string, args: CodexStart) {
    let rpc: CodexConnection | undefined
    let submitted = false
    try {
      const run = this.get(id)
      const afterLaunch = await this.board.mutate(undefined, (board) => {
        const task = board.tasks.find((entry) => entry.id === run.taskId)
        if (!task || task.version !== args.expectedVersion || !['todo', 'in_progress'].includes(task.status) || !samePath(taskProject(task, board.projects)?.path ?? '', run.cwd)) throw new BoardError(409, 'conflict', '启动前任务或项目已变化，未发送执行请求。')
        task.status = 'in_progress'; task.updatedAt = Date.now()
        task.activity.push({ id: randomUUID(), kind: 'comment', text: '人工请求启动 Codex，会话输出和权限核对见执行面板；执行结束不等于人工验收。', createdAt: Date.now() })
      })
      const launchedVersion = afterLaunch.tasks.find((entry) => entry.id === run.taskId)?.version
      if (launchedVersion !== undefined) {
        await this.change(id, (current) => { current.postLaunchTaskVersion = launchedVersion })
      }
      if (this.closing || this.get(id).status !== 'starting') return
      rpc = await this.connect(run.cwd, (message) => this.track(this.handle(id, message)), (error) => {
        this.track(this.change(id, (current) => { if (active(current)) { current.status = 'disconnected'; current.error = error.message; current.pendingApprovals = [] } }).then(() => {}))
      })
      this.connections.set(id, rpc)
      if (this.closing || this.get(id).status !== 'starting') { await rpc.close(); return }
      const result = await rpc.request(run.threadId ? 'thread/resume' : 'thread/start', {
        ...(run.threadId ? { threadId: run.threadId } : { ephemeral: false }), cwd: run.cwd,
        model: args.model === 'default' ? null : args.model, approvalPolicy: args.approval, approvalsReviewer: 'user', sandbox: args.permission,
        config: { 'sandbox_workspace_write.network_access': false, 'sandbox_workspace_write.writable_roots': [run.cwd], 'sandbox_workspace_write.exclude_tmpdir_env_var': true, 'sandbox_workspace_write.exclude_slash_tmp': true },
      })
      const sandbox = result.sandbox ?? result.sandboxPolicy
      // 先持久化真实 ID，即使权限核验失败也能在桌面定位空会话。
      await this.change(id, (current) => {
        if (typeof result.thread?.id === 'string' && (!run.threadId || result.thread.id === run.threadId)) current.threadId = result.thread.id
        if ((!run.threadId || result.thread?.id === run.threadId) && sandbox && typeof result.model === 'string' && typeof result.cwd === 'string') current.effective = { model: result.model, cwd: result.cwd, approval: result.approvalPolicy, reviewer: result.approvalsReviewer, sandbox }
      })
      const expectedType = { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess' }[args.permission]
      // Codex 的 workspaceWrite 默认授权 cwd，writableRoots 可能规范化为 [] 或仅含 cwd；绝不允许出现 cwd 之外的额外可写目录。
      const validWorkspaceRoots = Array.isArray(sandbox?.writableRoots) && sandbox.writableRoots.every((root: unknown) => typeof root === 'string' && samePath(root, run.cwd))
      if (!result.thread?.id || (run.threadId && result.thread.id !== run.threadId) || !samePath(result.cwd ?? '', run.cwd) || result.approvalPolicy !== args.approval || result.approvalsReviewer !== 'user' || sandbox?.type !== expectedType || typeof result.model !== 'string' || (args.model !== 'default' && result.model !== args.model) || (args.permission !== 'danger-full-access' && sandbox.networkAccess !== false) || (args.permission === 'workspace-write' && (!validWorkspaceRoots || sandbox.excludeTmpdirEnvVar !== true || sandbox.excludeSlashTmp !== true))) throw new Error('服务返回的模型、目录、人工审批或权限与请求不符，未发送任务消息。')
      if (run.parentRunId) {
        const history = await rpc.request('thread/read', { threadId: result.thread.id, includeTurns: true })
        if (!Array.isArray(history.thread?.turns) || history.thread.turns.some((turn: any) => turn.status === 'inProgress')) throw new Error('桌面端已有正在执行的轮次，未发送补充消息。')
        await this.change(id, (current) => { current.priorTurnIds = history.thread.turns.map((turn: any) => turn.id) })
      }
      const policy = args.permission === 'read-only' ? { type: 'readOnly', networkAccess: false } : args.permission === 'workspace-write' ? { type: 'workspaceWrite', writableRoots: [run.cwd], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true } : { type: 'dangerFullAccess' }
      await this.change(id, (current) => {
        if (this.closing || current.status !== 'starting') throw new BoardError(503, 'closed', '服务已关闭或启动已取消，任务消息未发送。')
        current.turnPolicy = policy; current.status = 'running'; this.event(current, '模型、目录和线程权限已核对，准备发送本轮消息。')
      })
      submitted = true
      const started = await rpc.request('turn/start', { threadId: result.thread.id, cwd: run.cwd, approvalPolicy: args.approval, approvalsReviewer: 'user', sandboxPolicy: policy, input: [{ type: 'text', text: run.prompt }] })
      await this.change(id, (current) => { if (typeof started.turn?.id === 'string' && (!current.turnId || current.turnId === started.turn.id)) current.turnId = started.turn.id })
    } catch (error) {
      try { await this.change(id, (current) => { if (!['completed', 'interrupted'].includes(current.status)) { current.status = submitted ? 'disconnected' : 'failed'; current.error = messageText(error); current.pendingApprovals = [] } }) }
      finally { if (rpc) await rpc.close(); this.connections.delete(id) }
    }
  }

  private async handle(id: string, message: RpcMessage) {
    const rpc = this.connections.get(id)
    const params = message.params ?? {}
    if (message.id !== undefined) {
      let reject = false
      try { await this.serial(async () => {
        const current = this.get(id)
        const requestTurnId = params.turnId ?? params.turn?.id
        if (!rpc || params.threadId !== current.threadId || !requestTurnId || requestTurnId !== current.turnId || current.priorTurnIds?.includes(requestTurnId) || !['running', 'waiting_approval'].includes(current.status) || current.requested.approval !== 'on-request') { reject = true; return }
        if (!['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(message.method ?? '') || (Array.isArray(params.availableDecisions) && !params.availableDecisions.includes('accept'))) {
          reject = true
          this.event(current, `已拒绝不支持的请求：${message.method}`)
          await this.save(current)
          return
        }
        const approvalId = randomUUID()
        this.approvals.set(approvalId, { runId: id, rpcId: message.id!, method: message.method! })
        current.status = 'waiting_approval'
        current.pendingApprovals.push({ id: approvalId, method: message.method!, details: JSON.stringify({ kind: params.kind, command: params.command, cwd: params.cwd, reason: params.reason, grantRoot: params.grantRoot, networkApprovalContext: params.networkApprovalContext, proposedExecpolicyAmendment: params.proposedExecpolicyAmendment, proposedNetworkPolicyAmendments: params.proposedNetworkPolicyAmendments }, null, 2).slice(0, 8000) })
        current.updatedAt = Date.now()
        await this.save(current)
      }) } catch (error) {
        for (const [key, approval] of this.approvals) if (approval.runId === id && approval.rpcId === message.id) this.approvals.delete(key)
        rpc?.reject(message.id)
        if (error instanceof BoardError) throw error
        return
      }
      if (reject) rpc?.reject(message.id)
      return
    }
    let finishedRun: StoredRun | undefined
    await this.serial(async () => {
      const current = this.get(id)
      if (params.threadId !== current.threadId || !['running', 'waiting_approval'].includes(current.status)) return
      const eventTurnId = params.turnId ?? params.turn?.id
      if (message.method === 'turn/started') {
        if (typeof eventTurnId !== 'string' || current.priorTurnIds?.includes(eventTurnId) || current.turnId && current.turnId !== eventTurnId) return
        current.turnId = eventTurnId
      } else if (!eventTurnId || eventTurnId !== current.turnId || current.priorTurnIds?.includes(eventTurnId)) return
      if (message.method === 'item/completed') {
        const item = params.item
        if (item?.type === 'agentMessage' && typeof item.text === 'string') {
          const text = current.output + (current.output ? '\n\n' : '') + item.text
          current.output = text.slice(0, MAX_OUTPUT); current.truncated ||= text.length > MAX_OUTPUT
        } else if (item?.type === 'commandExecution' || item?.type === 'fileChange') this.event(current, `${item.type === 'commandExecution' ? '命令' : '文件变更'}：${item.command ?? JSON.stringify(item.changes ?? [])}\n状态：${item.status ?? 'unknown'}${item.exitCode === undefined ? '' : `，退出码：${item.exitCode}`}\n${item.aggregatedOutput ?? ''}`)
      }
      if (message.method === 'turn/completed') {
        current.status = params.turn?.status === 'completed' ? 'completed' : params.turn?.status === 'interrupted' ? 'interrupted' : 'failed'
        current.error = params.turn?.error?.message; current.pendingApprovals = []
        this.event(current, '本轮已结束；执行结果已记录。')
        for (const [key, approval] of this.approvals) if (approval.runId === id) this.approvals.delete(key)
        finishedRun = structuredClone(current)
      }
      current.updatedAt = Date.now()
      await this.save(current)
    })
    if (finishedRun) {
      this.connections.delete(id)
      if (rpc) await rpc.close()
      this.notifyRunFinished(finishedRun)
    }
  }

  async decide(id: string, approvalId: string, approved: boolean) {
    await this.serial(async () => {
      const run = this.get(id)
      const entry = this.approvals.get(approvalId)
      const rpc = this.connections.get(id)
      if (!entry || entry.runId !== id || !rpc || !['running', 'waiting_approval'].includes(run.status) || !run.pendingApprovals.some((item) => item.id === approvalId)) throw new BoardError(409, 'codex_approval', '审批已失效，请同步状态。')
      run.pendingApprovals = run.pendingApprovals.filter((item) => item.id !== approvalId)
      run.status = run.pendingApprovals.length ? 'waiting_approval' : 'running'
      this.event(run, `人工${approved ? '允许本次' : '拒绝'}审批：${entry.method}`)
      run.updatedAt = Date.now()
      await this.save(run)
      this.approvals.delete(approvalId)
      try { rpc.respond(entry.rpcId, { decision: approved ? 'accept' : 'decline' }) }
      catch (error) {
        run.status = 'disconnected'; run.error = messageText(error); run.pendingApprovals = []; run.updatedAt = Date.now()
        await this.save(run)
        throw new BoardError(409, 'codex_approval', '审批结果未能发送，会话已标记断线，请同步历史。')
      }
    })
  }
  async stop(id: string) {
    const run = this.get(id)
    const rpc = this.connections.get(id)
    if (!rpc || !run.threadId || !run.turnId) throw new BoardError(409, 'codex_stop', '当前无法确认运行中的轮次，请稍后重试或在桌面版停止。')
    await rpc.request('turn/interrupt', { threadId: run.threadId, turnId: run.turnId })
    await this.change(id, (current) => this.event(current, '已发送停止请求，等待服务确认；未自动重发任务。'))
  }
  async refresh(id: string) {
    const run = this.get(id)
    if (this.connections.has(id) || !run.threadId) throw new BoardError(409, 'codex_refresh', '仅断线且有真实会话 ID 的记录需要同步。')
    let rpc: CodexConnection | undefined
    rpc = await this.connect(run.cwd, (message) => { if (message.id !== undefined) rpc?.reject(message.id) }, () => {})
    try {
      const result = await rpc.request('thread/read', { threadId: run.threadId, includeTurns: true })
      if (result.thread?.id !== run.threadId || !Array.isArray(result.thread.turns)) throw new Error('会话历史无效。')
      const turn = run.turnId ? result.thread.turns.find((turn: any) => turn.id === run.turnId) : result.thread.turns.find((turn: any) => !run.priorTurnIds?.includes(turn.id) && turn.items?.some((item: any) => item.type === 'userMessage' && item.content?.some((part: any) => part.type === 'text' && part.text === run.prompt)))
      if (!turn || !Array.isArray(turn.items)) throw new Error('尚未找到本轮历史；为避免重复执行，不会自动重发。')
      const wasDisconnected = run.status === 'disconnected'
      const updated = await this.change(id, (current) => {
        const output = turn.items.filter((item: any) => item.type === 'agentMessage' && typeof item.text === 'string').map((item: any) => item.text).join('\n\n')
        current.output = output.slice(0, MAX_OUTPUT); current.truncated = output.length > MAX_OUTPUT; current.turnId = turn.id
        current.status = turn.status === 'completed' ? 'completed' : turn.status === 'interrupted' ? 'interrupted' : turn.status === 'failed' ? 'failed' : 'disconnected'
        current.error = current.status === 'disconnected' ? '历史显示执行尚未结束，请在桌面端检查；不会重复发送。' : turn.error?.message
        this.event(current, '已从真实会话同步历史，没有发送新消息。')
      })
      if (wasDisconnected && ['completed', 'interrupted', 'failed'].includes(updated.status)) this.notifyRunFinished(updated)
    } finally { await rpc.close() }
  }
  async close() {
    this.closing = true
    await this.serial(async () => {
      for (const original of this.runs.values()) if (original.status === 'starting') {
        const run = structuredClone(original)
        run.status = 'failed'; run.pendingApprovals = []; run.error = '服务在启动阶段关闭，任务消息未发送；可以重新启动。'; run.updatedAt = Date.now()
        await this.save(run)
      }
    })
    for (const [id, rpc] of this.connections) {
      const run = this.get(id)
      if (run.threadId && run.turnId && active(run)) await rpc.request('turn/interrupt', { threadId: run.threadId, turnId: run.turnId }).catch(() => {})
      await this.change(id, (current) => { if (active(current)) { current.status = 'disconnected'; current.pendingApprovals = []; current.error = '看板服务关闭，请同步历史后继续。' } })
      await rpc.close()
    }
    this.connections.clear(); this.approvals.clear()
    await Promise.allSettled([...this.jobs]); await this.queue
  }
}
