import { randomUUID } from 'node:crypto'
import { formatCoordinationContext } from '../../src/task-coordination.ts'
import { mkdir, readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import type { z } from 'zod'
import { BoardError, type BoardStore } from '../store.ts'
import { samePath, writeJsonAtomic } from '../fs-atomic.ts'
import { projectGitBranches } from '../git.ts'
import { CodexRpc, type CodexConnector } from '../codex-rpc.ts'
import type { CodexService } from '../codex.ts'
import type { CodexRun } from '../../src/codex-types.ts'
import type { ContentEvidence } from '../../src/evidence-types.ts'
import {
  hasTaskId,
  isValidModelId,
  MAX_CHECKLIST_ITEMS,
  MAX_CHECKLIST_TEXT,
  taskProject,
  type Status,
  type Task,
  type Urgency,
} from '../../src/data.ts'
import {
  DEFAULT_SUPERVISOR_CONFIG,
  MAX_SUPERVISOR_PROMPT_SHORTCUTS,
  REVIEW_COOLDOWN_MS,
  type CodeReviewFinding,
  type CodeReviewReport,
  type CodeReviewRun,
  type SupervisorAction,
  type SupervisorMessage,
  type SupervisorProposal,
  type SupervisorState,
  type SupervisorTrigger,
} from '../../src/supervisor-types.ts'
import {
  CHAT_TRANSITIONS,
  codeReviewReportSchema,
  extractJsonObject,
  MAX_MESSAGES,
  MAX_OUTPUT,
  MAX_REVIEWS,
  messageText,
  persistedSchema,
  REVIEW_COMPLETED_TRANSITIONS,
  RUN_COMPLETED_TRANSITIONS,
  statusLabel,
  SUPERVISOR_SOURCE,
  supervisorChatSchema,
  supervisorConfigPatchSchema,
  supervisorResetSchema,
  supervisorTurnResponseSchema,
  TURN_TIMEOUT_MS,
  type PersistedSupervisor,
} from './schemas.ts'
import {
  buildCodeReviewPrompt,
  formatChatPrompt,
  formatReviewCompletedPrompt,
  formatRunCompletedPrompt,
  REVIEWER_SYSTEM_INSTRUCTIONS,
  safeGitSummary,
  SUPERVISOR_SYSTEM_INSTRUCTIONS,
} from './prompts.ts'
import { SupervisorContextSync } from './context-sync.ts'
import { ReadOnlyRpcRunner, ReadOnlyTurnError, validProjectDirectory } from './rpc-runner.ts'
import { writeReviewLog } from './review-log.ts'

function envReviewCooldownMs(fallback = REVIEW_COOLDOWN_MS): number {
  const raw = process.env.KANBAN_REVIEW_COOLDOWN_MS
  if (raw === undefined || raw.trim() === '') return fallback
  const parsed = Number(raw)
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 1_800_000 ? parsed : fallback
}

export interface SupervisorChangeEvent {
  unreadCount: number
  busy: boolean
  reviewTaskId?: string
}

export class SupervisorService {
  private directory: string
  private board: BoardStore
  private codex?: CodexService
  private state: PersistedSupervisor
  private contextSync: SupervisorContextSync
  private rpcRunner: ReadOnlyRpcRunner
  private saveQueue: Promise<unknown> = Promise.resolve()
  private supervisorQueue: Promise<unknown> = Promise.resolve()
  private proposalQueue: Promise<unknown> = Promise.resolve()
  private activeReviewTasks = new Set<string>()
  private reviewDispatching = false
  private reviewTimer?: ReturnType<typeof setTimeout>
  private reviewCooldownMs: number
  private reviewReadyAt = 0
  private jobs = new Set<Promise<void>>()
  private pendingChats = 0
  private listeners = new Set<(event: SupervisorChangeEvent) => void>()
  private busy = false
  private activeReason?: string
  private closing = false
  private reviewLogDirectory: string

  private constructor(
    directory: string,
    board: BoardStore,
    state: PersistedSupervisor,
    codex?: CodexService,
    connect: CodexConnector = CodexRpc.connect,
    turnTimeoutMs = TURN_TIMEOUT_MS,
    reviewLogDirectory = join(directory, 'review_log'),
    reviewCooldownMs = REVIEW_COOLDOWN_MS,
  ) {
    this.directory = directory
    this.board = board
    this.state = state
    this.codex = codex
    this.contextSync = new SupervisorContextSync(directory)
    this.rpcRunner = new ReadOnlyRpcRunner(connect, turnTimeoutMs)
    this.reviewLogDirectory = reviewLogDirectory
    this.reviewCooldownMs = reviewCooldownMs
  }

  onChanged(listener: (event: SupervisorChangeEvent) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private emitChanged(reviewTaskId?: string) {
    const payload: SupervisorChangeEvent = {
      unreadCount: this.state.unreadCount,
      busy: this.busy,
      ...(reviewTaskId ? { reviewTaskId } : {}),
    }
    for (const listener of this.listeners) {
      try { listener(payload) } catch { /* 忽略外部监听异常 */ }
    }
  }

  static async open(
    directory: string,
    board: BoardStore,
    options: { codex?: CodexService; connect?: CodexConnector; turnTimeoutMs?: number; reviewLogDirectory?: string; reviewCooldownMs?: number } = {},
  ) {
    const dir = join(directory, 'supervisor')
    const reviewLogDirectory = options.reviewLogDirectory ?? join(directory, 'review_log')
    await mkdir(dir, { recursive: true })
    let state: PersistedSupervisor = {
      config: { ...DEFAULT_SUPERVISOR_CONFIG },
      unreadCount: 0,
      messages: [],
      reviews: [],
      reworkCounts: {},
    }
    let recovered = false
    try {
      const parsed = persistedSchema.safeParse(JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')))
      if (!parsed.success) throw new Error('invalid supervisor state')
      state = {
        ...parsed.data,
        messages: parsed.data.messages.slice(-MAX_MESSAGES),
        reviews: parsed.data.reviews.slice(0, MAX_REVIEWS),
      }
      const crashReviewCooldownMs = state.config.reviewCooldownSeconds !== undefined
        ? state.config.reviewCooldownSeconds * 1000
        : (options.reviewCooldownMs ?? envReviewCooldownMs(REVIEW_COOLDOWN_MS))
      for (const review of state.reviews) {
        if (review.status === 'running') {
          review.status = 'failed'
          review.error = '服务已重启，代码审查会话未完成，请重新发起审查。'
          review.updatedAt = Date.now()
          state.reviewReadyAt = crashReviewCooldownMs > 0 ? review.updatedAt + crashReviewCooldownMs : undefined
          try { review.reportPath = await writeReviewLog(reviewLogDirectory, review) }
          catch (error) { review.error += ` 报告保存失败：${messageText(error)}` }
          recovered = true
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new Error('主管 Agent 状态文件损坏，已停止启动以避免覆盖。', { cause: error })
      }
    }
    const defaultReviewCooldownMs = options.reviewCooldownMs ?? envReviewCooldownMs(REVIEW_COOLDOWN_MS)
    const effectiveInitialCooldown = state.config.reviewCooldownSeconds !== undefined
      ? state.config.reviewCooldownSeconds * 1000
      : defaultReviewCooldownMs
    if (state.reviewReadyAt !== undefined) {
      if (effectiveInitialCooldown === 0) {
        state.reviewReadyAt = undefined
        recovered = true
      } else {
        const clampedReadyAt = Math.min(state.reviewReadyAt, Date.now() + effectiveInitialCooldown)
        if (clampedReadyAt !== state.reviewReadyAt) {
          state.reviewReadyAt = clampedReadyAt
          recovered = true
        }
      }
    }
    const service = new SupervisorService(dir, board, state, options.codex, options.connect ?? CodexRpc.connect, options.turnTimeoutMs ?? TURN_TIMEOUT_MS, reviewLogDirectory, effectiveInitialCooldown)
    service.syncTimingToServices()
    if (recovered) await service.persist()
    for (const review of state.reviews) if (review.status === 'queued') service.activeReviewTasks.add(review.taskId)
    options.codex?.setOnRunFinished((run) => service.onWorkerRunFinished(run))
    service.scheduleReview()
    return service
  }

  private persist(update: (draft: PersistedSupervisor) => void = () => {}, reviewTaskId?: string): Promise<void> {
    const result = this.saveQueue.then(async () => {
      const snapshot = structuredClone(this.state)
      update(snapshot)
      await writeJsonAtomic(join(this.directory, 'state.json'), snapshot)
      this.state = snapshot
      this.emitChanged(reviewTaskId)
    })
    this.saveQueue = result.catch(() => undefined)
    return result
  }

  private track(job: Promise<void>) {
    this.jobs.add(job)
    void job.catch((error) => console.error('主管 Agent 后台任务失败：', messageText(error))).finally(() => this.jobs.delete(job))
  }

  snapshot(): SupervisorState {
    return structuredClone({
      config: this.state.config,
      busy: this.busy,
      activeReason: this.activeReason,
      threadId: this.state.threadId,
      effectiveModel: this.state.effectiveModel,
      unreadCount: this.state.unreadCount,
      messages: this.state.messages,
      reviews: this.state.reviews,
      reworkCounts: this.state.reworkCounts,
    })
  }

  listReviews(taskId: string): CodeReviewRun[] {
    return structuredClone(this.state.reviews.filter((entry) => entry.taskId === taskId))
  }

  activeReviewTaskIds(taskIds: ReadonlySet<string>): string[] {
    const matched = new Set<string>()
    for (const id of taskIds) {
      if (this.activeReviewTasks.has(id)) matched.add(id)
    }
    for (const review of this.state.reviews) {
      if ((review.status === 'running' || review.status === 'queued') && taskIds.has(review.taskId)) {
        matched.add(review.taskId)
      }
    }
    return [...matched]
  }

  assertBoardMutation(current: import('../../src/data.ts').BoardData, next: import('../../src/data.ts').BoardData) {
    const nextTrashedTasks = next.trashedTasks ?? []
    const nextTrashedProjects = next.trashedProjects ?? []
    const removedIds = new Set([
      ...current.tasks.filter((task) => !next.tasks.some((candidate) => candidate.id === task.id)).map((task) => task.id),
      ...(current.trashedTasks ?? [])
        .filter((task) => !next.tasks.some((candidate) => candidate.id === task.id) && !nextTrashedTasks.some((candidate) => candidate.id === task.id))
        .map((task) => task.id),
    ])
    const removedProjectIds = new Set([
      ...current.projects.filter((project) => !next.projects.some((candidate) => candidate.id === project.id)).map((project) => project.id),
      ...(current.trashedProjects ?? [])
        .filter((project) => !next.projects.some((candidate) => candidate.id === project.id) && !nextTrashedProjects.some((candidate) => candidate.id === project.id))
        .map((project) => project.id),
    ])
    const activeTaskIds = new Set(this.activeReviewTaskIds(removedIds))
    if (removedProjectIds.size > 0) {
      for (const review of this.state.reviews) {
        if ((review.status === 'running' || review.status === 'queued') && removedProjectIds.has(review.projectId)) {
          activeTaskIds.add(review.taskId)
        }
      }
    }
    if (activeTaskIds.size > 0) {
      throw new BoardError(409, 'review_active_task', `任务（${[...activeTaskIds].join('、')}）正在排队或执行代码审查，请等待审查结束后再移入垃圾箱或删除。`)
    }
  }

  private syncTimingToServices() {
    const cfg = this.state.config
    if (cfg.reviewCooldownSeconds !== undefined) {
      this.reviewCooldownMs = cfg.reviewCooldownSeconds * 1000
      const maxReady = Date.now() + this.reviewCooldownMs
      if (this.reviewCooldownMs === 0) {
        this.reviewReadyAt = 0
        this.state.reviewReadyAt = undefined
      } else {
        if (this.reviewReadyAt > maxReady) this.reviewReadyAt = maxReady
        if (this.state.reviewReadyAt !== undefined && this.state.reviewReadyAt > maxReady) {
          this.state.reviewReadyAt = maxReady
        }
      }
      if (this.reviewTimer) {
        clearTimeout(this.reviewTimer)
        this.reviewTimer = undefined
      }
    }
    if (cfg.executionStartIntervalSeconds !== undefined || cfg.executionCooldownSeconds !== undefined) {
      this.codex?.updateTiming({
        ...(cfg.executionStartIntervalSeconds !== undefined ? { startIntervalMs: cfg.executionStartIntervalSeconds * 1000 } : {}),
        ...(cfg.executionCooldownSeconds !== undefined ? { cooldownMs: cfg.executionCooldownSeconds * 1000 } : {}),
      })
    }
  }

  async updateConfig(input: unknown): Promise<SupervisorState> {
    const parsed = supervisorConfigPatchSchema.safeParse(input)
    if (!parsed.success) throw new BoardError(400, 'supervisor_config', parsed.error.issues[0]?.message ?? '主管配置参数无效。')
    const { addPromptShortcut, removePromptShortcutId, ...patch } = parsed.data
    await this.persist((draft) => {
      const modelChanged = patch.model !== undefined && patch.model !== draft.config.model
      let promptShortcuts = draft.config.promptShortcuts
      if (removePromptShortcutId) {
        if (!promptShortcuts.some((shortcut) => shortcut.id === removePromptShortcutId)) {
          throw new BoardError(404, 'supervisor_prompt_not_found', '该自定义提示词已不存在，请刷新后重试。')
        }
        promptShortcuts = promptShortcuts.filter((shortcut) => shortcut.id !== removePromptShortcutId)
      }
      if (addPromptShortcut) {
        if (promptShortcuts.length >= MAX_SUPERVISOR_PROMPT_SHORTCUTS) {
          throw new BoardError(400, 'supervisor_prompt_limit', `最多创建 ${MAX_SUPERVISOR_PROMPT_SHORTCUTS} 个提示词按钮，请先删除一个再新增。`)
        }
        promptShortcuts = [...promptShortcuts, { id: randomUUID(), ...addPromptShortcut }]
      }
      draft.config = { ...draft.config, ...patch, promptShortcuts }
      if (patch.reviewCooldownSeconds !== undefined) {
        const nextMs = patch.reviewCooldownSeconds * 1000
        if (nextMs === 0) draft.reviewReadyAt = undefined
        else if (draft.reviewReadyAt !== undefined) draft.reviewReadyAt = Math.min(draft.reviewReadyAt, Date.now() + nextMs)
      }
      // 切换主管模型时清空旧 threadId，确保下一轮按新模型建立线程。
      if (modelChanged) {
        draft.threadId = undefined
        draft.effectiveModel = undefined
      }
    })
    this.syncTimingToServices()
    this.scheduleReview()
    return this.snapshot()
  }

  async markRead(): Promise<SupervisorState> {
    if (this.state.unreadCount > 0) {
      await this.persist((draft) => { draft.unreadCount = 0 })
    }
    return this.snapshot()
  }

  async reset(input: unknown = {}): Promise<SupervisorState> {
    const parsed = supervisorResetSchema.safeParse(input)
    if (!parsed.success) throw new BoardError(400, 'supervisor_reset', '重置参数无效。')
    if (this.busy || this.pendingChats > 0 || this.jobs.size > 0) throw new BoardError(409, 'supervisor_busy', '主管正在处理当前轮次，请稍后再重置会话。')
    await this.persist((draft) => {
      const hadThread = Boolean(draft.threadId)
      draft.threadId = undefined
      draft.effectiveModel = undefined
      if (parsed.data.clearMessages) {
        draft.messages = []
        draft.unreadCount = 0
      } else if (hadThread) {
        draft.messages = [...draft.messages, {
          id: randomUUID(),
          role: 'system' as const,
          text: '已开启新对话，后续消息将建立新的主管会话线程（历史记录已保留在上方）。',
          createdAt: Date.now(),
        }].slice(-MAX_MESSAGES)
      }
    })
    return this.snapshot()
  }

  async chat(input: unknown): Promise<SupervisorState> {
    if (this.closing) throw new BoardError(503, 'closed', '服务正在关闭。')
    const parsed = supervisorChatSchema.safeParse(input)
    if (!parsed.success) throw new BoardError(400, 'supervisor_chat', parsed.error.issues[0]?.message ?? '消息内容无效。')
    const { message, taskId } = parsed.data
    if (taskId && !this.board.snapshot().tasks.some((entry) => entry.id === taskId)) {
      throw new BoardError(404, 'task', '关联的任务不存在。')
    }
    const userMessage: SupervisorMessage = {
      id: randomUUID(),
      role: 'user',
      trigger: 'chat',
      taskId,
      text: message,
      createdAt: Date.now(),
    }
    this.pendingChats++
    try {
      await this.pushMessage(userMessage, false)
      if (!this.closing) this.enqueueSupervisorTurn('chat', taskId ? `正在处理关于 ${taskId} 的对话` : '正在回复你的消息', async () => {
        const context = await this.syncContext({ focusedTaskId: taskId })
        return { prompt: formatChatPrompt(context.snapshotVersion, message, taskId, context.focusedTaskFile), taskId }
      })
    } finally { this.pendingChats-- }
    return this.snapshot()
  }

  onWorkerRunFinished(run: CodexRun) {
    if (this.closing || !this.state.config.enabled) return
    const board = this.board.snapshot()
    const task = board.tasks.find((entry) => entry.id === run.taskId)
    if (!task || task.status === 'done') return
    const expectedVersion = run.postLaunchTaskVersion ?? run.taskVersion
    this.enqueueSupervisorTurn('run_completed', `正在研判 ${run.taskId} 的执行结果`, async () => {
      const freshBoard = this.board.snapshot()
      const currentTask = freshBoard.tasks.find((entry) => entry.id === run.taskId)
      if (!currentTask || currentTask.status === 'done') return null
      const latestRun = this.codex?.list(run.taskId)[0]
      const staleReason =
        (latestRun && latestRun.id !== run.id)
          ? `任务 ${run.taskId} 已有更新的执行记录，本轮旧执行结果已过期，未自动移动卡片，请人工确认后处理。`
          : (currentTask.status !== 'in_progress' || currentTask.version !== expectedVersion)
            ? `任务 ${run.taskId} 在执行期间已更新（执行基于版本 v${expectedVersion}，当前为版本 v${currentTask.version} / 状态「${statusLabel(currentTask.status)}」），本次结果已保留但未自动移动卡片，请人工确认后处理。`
            : undefined
      if (staleReason) {
        await this.pushMessage({
          id: randomUUID(),
          role: 'supervisor',
          trigger: 'run_completed',
          taskId: run.taskId,
          text: staleReason,
          createdAt: Date.now(),
          needsAttention: true,
        }, true)
        return null
      }
      const project = taskProject(currentTask, freshBoard.projects)
      const gitSummary = await safeGitSummary(project?.path ?? run.cwd, run.gitBaseline)
      const context = await this.syncContext({ precomputedGitSummary: { taskId: run.taskId, summary: gitSummary } })
      const prompt = formatRunCompletedPrompt(
        context.snapshotVersion,
        run,
        currentTask,
        gitSummary,
        this.state.reworkCounts[run.taskId] ?? 0,
        formatCoordinationContext(currentTask, freshBoard),
        this.codex?.list(run.taskId).filter((entry) => entry.id !== run.id).slice(0, 2).map((entry) =>
          `此前轮次 ${entry.id} [${entry.status}]：${entry.output.slice(-2500)}`).join('\n') ?? '',
      )
      return {
        prompt,
        taskId: run.taskId,
        guard: {
          scopedTaskId: run.taskId,
          expectedVersion,
          expectedStatus: 'in_progress' as Status,
          expectedRunId: run.id,
        },
      }
    })
  }

  maybeAutoStartReview(taskId: string) {
    if (this.closing || !this.state.config.autoReviewOnInReview || this.activeReviewTasks.has(taskId)) return
    const board = this.board.snapshot()
    const target = board.tasks.find((entry) => entry.id === taskId)
    const project = target ? taskProject(target, board.projects) : undefined
    if (!target || target.status !== 'in_review' || !project?.path) return
    void this.startCodeReview(taskId).catch(async (error) => {
      if (error instanceof BoardError && error.code === 'review_busy') return
      if (this.closing) return
      await this.pushMessage({
        id: randomUUID(),
        role: 'system',
        trigger: 'review_completed',
        taskId,
        text: `自动启动 ${taskId} 代码审查失败：${messageText(error)}`,
        createdAt: Date.now(),
        needsAttention: true,
        error: messageText(error),
      }, true, taskId)
    }).catch((error) => console.error('自动审查错误记录保存失败：', messageText(error)))
  }

  async startCodeReview(taskId: string): Promise<CodeReviewRun> {
    if (this.closing) throw new BoardError(503, 'closed', '服务正在关闭。')
    if (this.activeReviewTasks.has(taskId)) {
      throw new BoardError(409, 'review_busy', '该任务已有排队或正在进行的代码审查，请等待本轮完成。')
    }
    // 在第一次异步操作前同步占位，防止并发请求穿透去重检查。
    this.activeReviewTasks.add(taskId)
    try {
      const board = this.board.snapshot()
      const task = board.tasks.find((entry) => entry.id === taskId)
      if (!task) throw new BoardError(404, 'task', '任务不存在。')
      if (task.status === 'done') throw new BoardError(409, 'review_status', '已完成任务无需再次发起代码审查。')
      const project = taskProject(task, board.projects)
      if (!project?.path) throw new BoardError(400, 'review_path', '任务所属项目尚未设置真实目录，无法启动只读代码审查。')
      const cwd = await validProjectDirectory(project.path)
      if (this.closing) throw new BoardError(503, 'closed', '服务正在关闭。')
      const latestBoard = this.board.snapshot()
      const latestTask = latestBoard.tasks.find((entry) => entry.id === taskId)
      const latestProject = latestTask ? taskProject(latestTask, latestBoard.projects) : undefined
      if (!latestTask || latestTask.status === 'done' || latestTask.version !== task.version || latestProject?.id !== project.id || !latestProject.path || !samePath(latestProject.path, cwd)) {
        throw new BoardError(409, 'conflict', '送审前任务或项目已变化，请刷新确认后重试。')
      }
      const now = Date.now()
      const review: CodeReviewRun = {
        id: randomUUID(),
        taskId: task.id,
        projectId: project.id,
        taskVersion: task.version ?? 1,
        title: task.title,
        cwd,
        model: this.state.config.reviewerModel,
        status: 'queued',
        createdAt: now,
        updatedAt: now,
        output: '',
      }
      await this.persist((draft) => {
        const pending = draft.reviews.filter((entry) => entry.status === 'queued' || entry.status === 'running')
        if (pending.length >= MAX_REVIEWS) throw new BoardError(409, 'review_queue_full', '审查队列已满，请等待已有审查完成。')
        const finished = draft.reviews.filter((entry) => entry.status !== 'queued' && entry.status !== 'running')
        draft.reviews = [review, ...pending, ...finished].slice(0, MAX_REVIEWS)
      }, task.id)
      this.scheduleReview()
      return structuredClone(review)
    } catch (error) {
      this.activeReviewTasks.delete(taskId)
      throw error
    }
  }

  private scheduleReview() {
    if (this.closing || this.reviewDispatching || this.reviewTimer) return
    const next = this.state.reviews.filter((entry) => entry.status === 'queued').at(-1)
    if (!next) return
    const delay = Math.max(this.reviewReadyAt, this.state.reviewReadyAt ?? 0) - Date.now()
    if (delay > 0) {
      this.reviewTimer = setTimeout(() => { this.reviewTimer = undefined; this.scheduleReview() }, Math.min(2_147_483_647, delay))
      this.reviewTimer.unref()
      return
    }
    // 同步占用全局唯一审查名额，人工与自动送审共用此入口。
    this.reviewDispatching = true
    this.track(this.executeCodeReview(next.id).finally(() => {
      // 即使结果落盘失败，也不能立即启动下一轮。
      this.reviewReadyAt = Date.now() + this.reviewCooldownMs
      this.reviewDispatching = false
      this.scheduleReview()
    }))
  }

  private serialProposal<T>(action: () => Promise<T>): Promise<T> {
    const result = this.proposalQueue.then(action)
    this.proposalQueue = result.catch(() => undefined)
    return result
  }

  applyProposal(proposalId: string): Promise<{ state: SupervisorState; board: ReturnType<BoardStore['snapshot']> }> {
    return this.serialProposal(async () => {
      const found = this.findProposal(proposalId)
      if (!found) throw new BoardError(404, 'proposal', '主管提案不存在。')
      if (found.status !== 'pending') throw new BoardError(409, 'proposal_state', '该提案已处理，不能重复应用。')

      let createdTaskId: string | undefined
      const updatedBoard = await this.board.mutate(undefined, (draft) => {
        const now = Date.now()
        if (found.kind === 'optimize_task') {
          const task = draft.tasks.find((entry) => entry.id === found.taskId)
          if (!task) throw new BoardError(404, 'task', '目标任务已不存在，无法应用优化提案。')
          if (task.status === 'done') throw new BoardError(409, 'human_only', '已完成任务不能通过提案修改。')
          // 旧交接提案可沿用原版本字段；无版本的历史正文提案须重新生成。
          const proposalVersion = found.taskVersion ?? (found.coordination ? found.coordinationTaskVersion : undefined)
          if (proposalVersion === undefined || task.version !== proposalVersion) throw new BoardError(409, 'task_version', '提案生成后任务已更新或缺少版本依据，请主管根据最新记录重新提出建议，避免覆盖人工修改。')
          if (found.title) task.title = found.title
          if (found.coordination) task.coordination = { ...task.coordination, ...structuredClone(found.coordination) }
          if (found.description !== undefined) task.description = found.description
          if (found.checklist) {
            const existingChecked = new Map(task.checklist.map((item) => [item.text, item.checked]))
            task.checklist = found.checklist.slice(0, MAX_CHECKLIST_ITEMS).map((text) => ({
              id: randomUUID(),
              text: text.slice(0, MAX_CHECKLIST_TEXT),
              checked: existingChecked.get(text) ?? false,
            }))
          }
          task.updatedAt = now
          task.activity.push({
            id: randomUUID(),
            kind: 'updated',
            text: `人工采纳主管优化建议：${found.summary}`,
            createdAt: now,
          })
        } else {
          const project = draft.projects.find((entry) => entry.id === found.projectId)
          if (!project) throw new BoardError(404, 'project', '目标项目已不存在，无法创建任务。')
          let number = draft.nextNumber
          while (hasTaskId(draft, `KB-${String(number).padStart(3, '0')}`)) number++
          const id = `KB-${String(number).padStart(3, '0')}`
          const targetStatus = found.targetStatus === 'saved' ? 'saved' : 'todo'
          const modelId = found.modelId && isValidModelId(found.modelId) ? found.modelId : 'default'
          const urgency: Urgency = found.urgency ?? 'normal'
          draft.tasks.unshift({
            id,
            title: found.title ?? '主管建议任务',
            ...(found.coordination ? { coordination: structuredClone(found.coordination) } : {}),
            description: found.description ?? '',
            projectId: project.id,
            modelId,
            urgency,
            status: targetStatus,
            createdAt: now,
            updatedAt: now,
            checklist: (found.checklist ?? []).slice(0, MAX_CHECKLIST_ITEMS).map((text) => ({
              id: randomUUID(),
              text: text.slice(0, MAX_CHECKLIST_TEXT),
              checked: false,
            })),
            activity: [{
              id: proposalId,
              kind: 'created',
              text: `人工采纳主管建议，创建任务并进入「${statusLabel(targetStatus)}」：${found.summary}`,
              createdAt: now,
            }],
          })
          draft.nextNumber = number + 1
          createdTaskId = id
        }
      }, proposalId)
      if (found.kind === 'create_task' && !createdTaskId) {
        createdTaskId = updatedBoard.tasks.find((task) => task.activity.some((event) => event.id === proposalId))?.id
      }
      await this.persist((draft) => {
        const proposal = draft.messages.flatMap((message) => message.proposals ?? []).find((entry) => entry.id === proposalId)
        if (!proposal) throw new BoardError(404, 'proposal', '主管提案不存在。')
        proposal.status = 'applied'
        if (createdTaskId) proposal.appliedTaskId = createdTaskId
      })
      return { state: this.snapshot(), board: updatedBoard }
    })
  }

  dismissProposal(proposalId: string): Promise<SupervisorState> {
    return this.serialProposal(async () => {
      const found = this.findProposal(proposalId)
      if (!found) throw new BoardError(404, 'proposal', '主管提案不存在。')
      if (found.status !== 'pending') throw new BoardError(409, 'proposal_state', '该提案已处理。')
      await this.persist((draft) => {
        const proposal = draft.messages.flatMap((message) => message.proposals ?? []).find((entry) => entry.id === proposalId)
        if (!proposal) throw new BoardError(404, 'proposal', '主管提案不存在。')
        proposal.status = 'dismissed'
      })
      return this.snapshot()
    })
  }

  prepareRestart() {
    const queuedCount = this.state.reviews.filter((entry) => entry.status === 'queued').length
    if (this.busy || this.pendingChats > 0 || this.reviewDispatching || this.activeReviewTasks.size > queuedCount || this.jobs.size > 0) {
      throw new BoardError(409, 'supervisor_active', '存在正在运行的主管研判或代码审查会话，请稍候完成后再重启。')
    }
    this.closing = true
    if (this.reviewTimer) { clearTimeout(this.reviewTimer); this.reviewTimer = undefined }
  }

  cancelRestart() {
    this.closing = false
    this.scheduleReview()
  }

  async waitIdle(): Promise<void> {
    while (true) {
      const pending = [...this.jobs]
      await this.supervisorQueue
      await this.proposalQueue
      await Promise.allSettled(pending)
      await this.saveQueue
      if (this.jobs.size === 0 && this.pendingChats === 0 && !this.busy) break
    }
  }

  async close(): Promise<void> {
    this.closing = true
    if (this.reviewTimer) { clearTimeout(this.reviewTimer); this.reviewTimer = undefined }
    await this.rpcRunner.abortAll()
    await Promise.allSettled([this.supervisorQueue, this.proposalQueue, ...this.jobs, this.saveQueue])
  }

  private findProposal(proposalId: string): SupervisorProposal | undefined {
    for (const message of this.state.messages) {
      const proposal = message.proposals?.find((entry) => entry.id === proposalId)
      if (proposal) return proposal
    }
    return undefined
  }

  private pushMessage(message: SupervisorMessage, incrementUnread: boolean, reviewTaskId?: string): Promise<void> {
    return this.persist((draft) => {
      draft.messages = [...draft.messages, message].slice(-MAX_MESSAGES)
      if (incrementUnread) draft.unreadCount += 1
    }, reviewTaskId)
  }

  private syncContext(options: {
    focusedTaskId?: string
    precomputedGitSummary?: { taskId: string; summary: string }
  }) {
    return this.contextSync.sync({
      board: this.board,
      codex: this.codex,
      reviews: this.state.reviews,
      reworkCounts: this.state.reworkCounts,
      isClosing: () => this.closing,
      ...options,
    })
  }

  private enqueueSupervisorTurn(
    trigger: SupervisorTrigger,
    reason: string,
    prepare: () => Promise<{
      prompt: string
      taskId?: string
      guard?: {
        scopedTaskId: string
        expectedVersion: number
        expectedStatus: Status
        expectedRunId?: string
        expectedReviewId?: string
        expectedEvidence?: ContentEvidence
      }
    } | null>,
  ) {
    const job = this.supervisorQueue.then(async () => {
      if (this.closing) return
      this.busy = true
      this.activeReason = reason
      this.emitChanged()
      let prepared: Awaited<ReturnType<typeof prepare>> = null
      try {
        const proposalVersions = new Map(this.board.snapshot().tasks.map((task) => [task.id, task.version ?? 1]))
        prepared = await prepare()
        if (!prepared || this.closing) return
        const cwd = await realpath(this.directory)
        const result = await this.rpcRunner.runTurn({
          cwd,
          model: this.state.config.model,
          resumeThreadId: this.state.threadId,
          allowFallbackToNewThread: true,
          developerInstructions: SUPERVISOR_SYSTEM_INSTRUCTIONS,
          prompt: prepared.prompt,
          isClosing: () => this.closing,
        })
        if (this.closing) return
        await this.persist((draft) => {
          draft.threadId = result.threadId
          draft.effectiveModel = result.effectiveModel
        })

        const parsedRaw = extractJsonObject(result.output)
        const parsed = supervisorTurnResponseSchema.safeParse(parsedRaw)

        let replyText = result.output.trim() || '主管已完成本轮研判，暂无额外补充。'
        let needsAttention = trigger !== 'chat'
        let appliedActions: SupervisorAction[] = []
        let proposals: SupervisorProposal[] = []
        let movedToReviewTaskIds: string[] = []

        if (parsed.success) {
          replyText = parsed.data.reply
          needsAttention = parsed.data.needsAttention ?? (trigger !== 'chat')
          const outcome = await this.executeSupervisorActions(trigger, parsed.data.actions ?? [], proposalVersions, prepared.guard)
          appliedActions = outcome.applied
          movedToReviewTaskIds = outcome.movedToReviewTaskIds
          if (outcome.staleNotice) {
            replyText = `${replyText}\n\n（注意：${outcome.staleNotice}）`
            needsAttention = true
          }
          proposals = this.sanitizeProposals(parsed.data.proposals ?? [], proposalVersions)
        }

        const supervisorMessage: SupervisorMessage = {
          id: randomUUID(),
          role: 'supervisor',
          trigger,
          taskId: prepared.taskId,
          text: replyText,
          createdAt: Date.now(),
          actions: appliedActions.length ? appliedActions : undefined,
          proposals: proposals.length ? proposals : undefined,
          needsAttention,
        }
        await this.pushMessage(supervisorMessage, trigger !== 'chat' || needsAttention)

        if (trigger === 'run_completed' || trigger === 'chat') {
          for (const reviewTaskId of movedToReviewTaskIds) {
            this.maybeAutoStartReview(reviewTaskId)
          }
        }
      } catch (error) {
        if (this.closing) return
        const text = messageText(error)
        await this.pushMessage({
          id: randomUUID(),
          role: 'system',
          trigger,
          taskId: prepared?.taskId,
          text: `主管本轮处理失败：${text}`,
          createdAt: Date.now(),
          needsAttention: true,
          error: text,
        }, true)
      } finally {
        this.busy = false
        this.activeReason = undefined
        this.emitChanged()
      }
    })
    this.supervisorQueue = job.catch(() => undefined)
    this.track(job)
  }

  private async executeCodeReview(reviewId: string) {
    const existing = this.state.reviews.find((entry) => entry.id === reviewId)
    if (!existing) return
    const completed = structuredClone(existing)
    const cwd = completed.cwd
    try {
      const board = this.board.snapshot()
      const task = board.tasks.find((entry) => entry.id === completed.taskId)
      const project = task ? taskProject(task, board.projects) : undefined
      if (!task || task.status === 'done' || task.version !== completed.taskVersion || project?.id !== completed.projectId || !project.path || !samePath(project.path, cwd)) {
        throw new Error('排队期间任务或项目已变化，已取消本轮审查，请确认后重新送审。')
      }
      await validProjectDirectory(cwd)
      if (this.closing) return
      completed.status = 'running'
      completed.startedAt = completed.updatedAt = Date.now()
      if (this.codex?.evidence) {
        const requiresEvidence = task.targetBranch !== undefined || await projectGitBranches(cwd).then((info) => info.state !== 'non_git', () => true)
        completed.contentEvidence = await this.codex.evidence.observe(task.id, task.projectId, cwd)
        if (completed.contentEvidence || requiresEvidence) completed.evidenceCheck = { state: 'unavailable', checkedAt: Date.now(), reason: completed.contentEvidence ? '审查尚未结束，内容版本尚未完成核对。' : '本轮 Git 内容快照未建立，审查适用性未知；请排查采集/存储失败后重新审查。' }
      }
      await this.persist((draft) => {
        Object.assign(draft.reviews.find((entry) => entry.id === reviewId)!, completed)
      }, task.id)
      const latestRun = (this.codex?.list(task.id) ?? [])[0]
      const baseline = this.codex?.taskGitBaseline?.(task.id) ?? latestRun?.gitBaseline
      const evidenceContext = this.codex?.evidence ? await this.codex.evidence.reviewContext(task.id, task.projectId, cwd, latestRun?.id) : undefined
      const prompt = await buildCodeReviewPrompt(task, cwd, latestRun, baseline, formatCoordinationContext(task, this.board.snapshot()), evidenceContext)
      const result = await this.rpcRunner.runTurn({
        cwd,
        model: completed.model,
        allowFallbackToNewThread: false,
        resetTimeoutOnActivity: true,
        developerInstructions: REVIEWER_SYSTEM_INSTRUCTIONS,
        prompt,
        isClosing: () => this.closing,
      })
      completed.threadId = result.threadId
      completed.effectiveModel = result.effectiveModel
      completed.output = result.output.slice(0, MAX_OUTPUT)
      completed.observedCommands = result.observedCommands
      const parsedRaw = extractJsonObject(result.output)
      const parsed = codeReviewReportSchema.safeParse(parsedRaw)
      let report: CodeReviewReport
      if (parsed.success) {
        const findings = parsed.data.findings as CodeReviewFinding[]
        const inconsistentPass = parsed.data.verdict !== 'changes_requested' && findings.length > 0
        const evidenceOnly = parsed.data.verdict === 'changes_requested' && findings.length === 0
        report = {
          verdict: inconsistentPass ? 'changes_requested' : evidenceOnly ? 'needs_evidence' : parsed.data.verdict,
          summary: inconsistentPass
            ? `【服务端一致性校正：审查结果包含需处理的问题，已强制判定为需修改】${parsed.data.summary}`
            : evidenceOnly ? `【无已确认代码修复项，保留审查并补充依据】${parsed.data.summary}` : parsed.data.summary,
          findings,
          verificationNotes: parsed.data.verificationNotes,
          limitations: parsed.data.limitations,
          evidenceRequests: parsed.data.evidenceRequests ?? (evidenceOnly ? [parsed.data.limitations] : undefined),
        }
      } else {
        throw new Error('代码审查 Agent 未返回完整的结构化结论（原因、影响、建议验证等字段），请查看原始输出并人工复核，不能视为通过。')
      }

      completed.status = 'completed'
      completed.report = report
      if (completed.contentEvidence && this.codex?.evidence) completed.evidenceCheck = await this.codex.evidence.check(task.id, task.projectId, cwd, completed.contentEvidence)
      completed.updatedAt = Date.now()
      // 先留存报告，成功后才交给主管闭环；落盘失败不得自动推进卡片。
      completed.reportPath = await writeReviewLog(this.reviewLogDirectory, completed)
      await this.persist((draft) => {
        const review = draft.reviews.find((entry) => entry.id === reviewId)
        if (!review) return
        Object.assign(review, completed)
        draft.reviewReadyAt = Date.now() + this.reviewCooldownMs
      }, task.id)
      const review = this.state.reviews.find((entry) => entry.id === reviewId)

      if (!this.closing && review) {
        const reviewSnapshot = structuredClone(review)
        this.enqueueSupervisorTurn('review_completed', `正在处理 ${task.id} 的代码审查结果`, async () => {
          const freshBoard = this.board.snapshot()
          const currentTask = freshBoard.tasks.find((entry) => entry.id === task.id)
          if (!currentTask || currentTask.status === 'done') return null
          const latestReview = this.state.reviews.find((entry) => entry.taskId === task.id)
          const staleReason =
            (latestReview && latestReview.id !== reviewSnapshot.id)
              ? `任务 ${task.id} 已有更新的代码审查记录，本次旧审查结果已保留但未自动移动卡片，请人工确认后处理。`
              : (currentTask.status !== 'in_review' || currentTask.version !== reviewSnapshot.taskVersion)
                ? `任务 ${task.id} 在代码审查期间已更新（审查基于版本 v${reviewSnapshot.taskVersion}，当前为版本 v${currentTask.version} / 状态「${statusLabel(currentTask.status)}」），本次审查报告已保留在审查面板但未自动移动卡片，请人工确认后处理。`
                : reviewSnapshot.evidenceCheck && reviewSnapshot.evidenceCheck.state !== 'matching'
                  ? `任务 ${task.id} 的审查内容已变化或无法核对；报告已保留，未据此自动通过或退回返工，请重新核对。`
                  : undefined
          if (staleReason) {
            await this.pushMessage({
              id: randomUUID(),
              role: 'supervisor',
              trigger: 'review_completed',
              taskId: task.id,
              text: staleReason,
              createdAt: Date.now(),
              needsAttention: true,
            }, true)
            return null
          }
          const context = await this.syncContext({})
          const supervisorPrompt = formatReviewCompletedPrompt(
            context.snapshotVersion,
            reviewSnapshot,
            currentTask,
            this.state.reworkCounts[reviewSnapshot.taskId] ?? 0,
            this.state.config.maxReworkCycles,
          )
          return {
            prompt: supervisorPrompt,
            taskId: task.id,
            guard: {
              scopedTaskId: task.id,
              expectedVersion: reviewSnapshot.taskVersion,
              expectedStatus: 'in_review' as Status,
              expectedReviewId: reviewSnapshot.id,
              expectedEvidence: reviewSnapshot.contentEvidence,
            },
          }
        })
      }
    } catch (error) {
      if (error instanceof ReadOnlyTurnError) Object.assign(completed, error.partialResult)
      let text = messageText(error)
      completed.status = 'failed'
      completed.error = text
      completed.updatedAt = Date.now()
      if (completed.reportPath) completed.error += ` 本轮先前的模型结论报告：${completed.reportPath}`
      try { completed.reportPath = await writeReviewLog(this.reviewLogDirectory, completed) }
      catch (saveError) { text += ` 报告保存失败：${messageText(saveError)}`; completed.error = text }
      await this.persist((draft) => {
        const review = draft.reviews.find((entry) => entry.id === reviewId)
        if (review) {
          Object.assign(review, completed)
        }
        draft.reviewReadyAt = Date.now() + this.reviewCooldownMs
        if (this.closing) return
        draft.messages = [...draft.messages, {
          id: randomUUID(),
          role: 'system' as const,
          trigger: 'review_completed' as const,
          taskId: completed.taskId,
          text: `${completed.taskId} 只读代码审查失败：${text}`,
          createdAt: Date.now(),
          needsAttention: true,
          error: text,
        }].slice(-MAX_MESSAGES)
        draft.unreadCount += 1
      }, completed.taskId)
    } finally {
      this.activeReviewTasks.delete(completed.taskId)
    }
  }

  private async executeSupervisorActions(
    trigger: SupervisorTrigger,
    actions: NonNullable<z.infer<typeof supervisorTurnResponseSchema>['actions']>,
    proposalVersions: Map<string, number>,
    guard?: {
      scopedTaskId: string
      expectedVersion: number
      expectedStatus: Status
      expectedRunId?: string
      expectedReviewId?: string
      expectedEvidence?: ContentEvidence
    },
  ): Promise<{ applied: SupervisorAction[]; movedToReviewTaskIds: string[]; staleNotice?: string }> {
    if (!actions.length) return { applied: [], movedToReviewTaskIds: [] }
    if (guard?.expectedEvidence) {
      const task = this.board.snapshot().tasks.find((entry) => entry.id === guard.scopedTaskId)
      const cwd = task && taskProject(task, this.board.snapshot().projects)?.path
      const check = task && cwd && await this.codex?.evidence?.check(task.id, task.projectId, cwd, guard.expectedEvidence)
      if (check && guard.expectedReviewId) await this.persist((draft) => {
        const review = draft.reviews.find((entry) => entry.id === guard.expectedReviewId)
        if (review) review.evidenceCheck = check
      }, guard.scopedTaskId)
      if (!check || check.state !== 'matching') return { applied: [], movedToReviewTaskIds: [], staleNotice: '主管处理期间代码内容已变化或无法核对，原审查结论未用于自动流转，请重新审查。' }
    }
    const allowedMap = trigger === 'chat'
      ? CHAT_TRANSITIONS
      : trigger === 'run_completed'
        ? RUN_COMPLETED_TRANSITIONS
        : REVIEW_COMPLETED_TRANSITIONS

    const applied: SupervisorAction[] = []
    const movedToReviewTaskIds: string[] = []
    const reworkOps: Array<{ taskId: string; op: 'inc' | 'clear' }> = []
    const unchangedTaskIds = new Set<string>()
    let staleNotice: string | undefined
    const checkedReviews = new Map<string, { id: string; version?: number; cwd: string; matching: boolean }>()
    for (const action of actions) {
      if (action.kind !== 'move_task' || checkedReviews.has(action.taskId)) continue
      const board = this.board.snapshot()
      const task = board.tasks.find((entry) => entry.id === action.taskId)
      const review = this.state.reviews.find((entry) => entry.taskId === action.taskId && entry.status === 'completed' && entry.report)
      if (task?.status !== 'in_review' || !review || !review.contentEvidence && !review.evidenceCheck) continue
      const cwd = taskProject(task, board.projects)?.path ?? ''
      const check = review.contentEvidence ? await this.codex?.evidence?.check(task.id, task.projectId, cwd, review.contentEvidence) : review.evidenceCheck
      checkedReviews.set(task.id, { id: review.id, version: task.version, cwd, matching: check?.state === 'matching' })
      if (check) await this.persist((draft) => {
        const stored = draft.reviews.find((entry) => entry.id === review.id)
        if (stored) stored.evidenceCheck = check
      }, task.id)
    }

    const updatedBoard = await this.board.mutate(undefined, (draft) => {
      if (guard) {
        const guardedTask = draft.tasks.find((entry) => entry.id === guard.scopedTaskId)
        const newerRun = guard.expectedRunId && this.codex && this.codex.list(guard.scopedTaskId)[0]?.id !== guard.expectedRunId
        const newerReview = guard.expectedReviewId && this.state.reviews.find((entry) => entry.taskId === guard.scopedTaskId)?.id !== guard.expectedReviewId
        if (!guardedTask) {
          staleNotice = `任务 ${guard.scopedTaskId} 已不存在，未执行自动流转动作。`
          return false
        }
        if (newerRun || newerReview) {
          staleNotice = `任务 ${guard.scopedTaskId} 已有更新的执行/审查记录，已跳过过期的自动流转动作，请人工确认。`
          return false
        }
        if (guardedTask.version !== guard.expectedVersion || guardedTask.status !== guard.expectedStatus) {
          staleNotice = `任务 ${guard.scopedTaskId} 在本轮期间已更新（快照版本 v${guard.expectedVersion}，当前版本 v${guardedTask.version} / 状态「${statusLabel(guardedTask.status)}」），已跳过自动移卡，请人工确认。`
          return false
        }
      }

      const now = Date.now()
      for (const action of actions) {
        if (guard && action.taskId !== guard.scopedTaskId) continue
        const task = draft.tasks.find((entry) => entry.id === action.taskId)
        if (!task) continue
        if (task.version === proposalVersions.get(task.id)) unchangedTaskIds.add(task.id)
        if (action.kind === 'move_task') {
          const checked = checkedReviews.get(task.id)
          if (checked && (!checked.matching || checked.version !== task.version || !samePath(taskProject(task, draft.projects)?.path ?? '', checked.cwd) || this.state.reviews.find((entry) => entry.taskId === task.id && entry.status === 'completed' && entry.report)?.id !== checked.id)) {
            staleNotice = '代码内容已变化、审查记录已更新或无法核对，原报告未用于移卡，请重新审查。'
            continue
          }
          // 新排队或失败记录不替代已有结论，过期的通过报告也不能解除证据门禁。
          const report = this.state.reviews.find((review) => review.taskId === task.id && review.status === 'completed' && review.report &&
            (!guard?.expectedReviewId || review.id === guard.expectedReviewId) &&
            (review.taskVersion === task.version || review.report.verdict === 'needs_evidence'))?.report
          if (trigger === 'review_completed' || task.status === 'in_review' && report?.verdict === 'needs_evidence') {
            // 证据不足既不通过也不返工，不能由模型输出绕过此边界。
            if (!report || report.verdict === 'needs_evidence' || report.verdict === 'changes_requested' && !report.findings.length) {
              staleNotice = '当前审查待补充依据，未执行移卡建议；任务保留待审查，不计代码返工。'
              continue
            }
            if (report.verdict === 'changes_requested' && action.to === 'in_acceptance' || report.verdict === 'pass' && action.to === 'todo') {
              staleNotice = '移卡建议与已保存的代码审查结论不符，未执行该建议。'
              continue
            }
          }
          const from = task.status
          const to = action.to as Status
          if (from === to) continue
          if (!allowedMap[from]?.includes(to)) continue
          task.status = to
          task.updatedAt = now
          task.activity.push({
            id: randomUUID(),
            kind: 'status',
            text: `主管将任务从「${statusLabel(from)}」移至「${statusLabel(to)}」：${action.reason}`,
            createdAt: now,
            source: SUPERVISOR_SOURCE,
          })
          if (from === 'in_review' && to === 'todo') {
            reworkOps.push({ taskId: task.id, op: 'inc' })
          } else if (to === 'in_acceptance') {
            reworkOps.push({ taskId: task.id, op: 'clear' })
          }
          if (to === 'in_review' && !movedToReviewTaskIds.includes(task.id)) movedToReviewTaskIds.push(task.id)
          applied.push({
            kind: 'move_task',
            taskId: task.id,
            from,
            to,
            detail: `${task.id}：${statusLabel(from)} → ${statusLabel(to)}（${action.reason}）`,
          })
        } else {
          task.updatedAt = now
          task.activity.push({
            id: randomUUID(),
            kind: trigger === 'review_completed' ? 'review' : 'comment',
            text: action.text,
            createdAt: now,
            source: SUPERVISOR_SOURCE,
          })
          applied.push({
            kind: 'comment',
            taskId: task.id,
            detail: `${task.id}：已记录主管${trigger === 'review_completed' ? '转述审查意见' : '备注'}`,
          })
        }
      }
      if (applied.length === 0) return false
    })

    // 仅沿用本轮自身动作推进的版本；推理期间或动作提交后的外部修改仍使提案过期。
    for (const task of updatedBoard.tasks) {
      if (unchangedTaskIds.has(task.id)) proposalVersions.set(task.id, task.version!)
    }

    if (reworkOps.length) await this.persist((draft) => {
      for (const item of reworkOps) {
        if (item.op === 'inc') draft.reworkCounts[item.taskId] = (draft.reworkCounts[item.taskId] ?? 0) + 1
        else delete draft.reworkCounts[item.taskId]
      }
    })

    return { applied, movedToReviewTaskIds, staleNotice }
  }

  private sanitizeProposals(
    raw: NonNullable<z.infer<typeof supervisorTurnResponseSchema>['proposals']>,
    taskVersions: Map<string, number>,
  ): SupervisorProposal[] {
    const board = this.board.snapshot()
    const proposals: SupervisorProposal[] = []
    const now = Date.now()
    for (const item of raw) {
      if (item.kind === 'optimize_task') {
        const task = board.tasks.find((entry) => entry.id === item.taskId)
        if (!task || task.status === 'done') continue
        if (!item.title && item.description === undefined && !item.checklist && !item.coordination) continue
        proposals.push({
          id: randomUUID(),
          kind: 'optimize_task',
          status: 'pending',
          createdAt: now,
          summary: item.summary,
          coordination: item.coordination,
          taskVersion: taskVersions.get(task.id),
          ...(item.coordination ? { coordinationTaskVersion: taskVersions.get(task.id) } : {}),
          taskId: task.id,
          title: item.title,
          description: item.description,
          checklist: item.checklist,
        })
      } else {
        const project = board.projects.find((entry) => entry.id === item.projectId)
        if (!project) continue
        proposals.push({
          id: randomUUID(),
          kind: 'create_task',
          status: 'pending',
          createdAt: now,
          summary: item.summary,
          projectId: project.id,
          coordination: item.coordination,
          title: item.title,
          description: item.description ?? '',
          targetStatus: item.targetStatus ?? 'todo',
          urgency: item.urgency ?? 'normal',
          modelId: item.modelId,
          checklist: item.checklist,
        })
      }
    }
    return proposals
  }
}
