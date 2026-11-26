import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readdir, readFile, realpath, rename, stat, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, join, normalize, relative, resolve } from 'node:path'
import { z } from 'zod'
import { BoardError, type BoardStore } from './store.ts'
import { CodexRpc, type CodexConnection, type CodexConnector, type RpcMessage } from './codex-rpc.ts'
import type { CodexService } from './codex.ts'
import { projectGitOverview, projectGitPatch } from './git.ts'
import type { CodexRun } from '../src/codex-types.ts'
import {
  isValidModelId,
  MAX_CHECKLIST_ITEMS,
  MAX_CHECKLIST_TEXT,
  STATUSES,
  taskProject,
  type Status,
  type Task,
  type Urgency,
} from '../src/data.ts'
import {
  DEFAULT_SUPERVISOR_CONFIG,
  MAX_SUPERVISOR_PROMPT_SHORTCUTS,
  MAX_SUPERVISOR_PROMPT_TITLE,
  MAX_SUPERVISOR_PROMPT_LENGTH,
  type CodeReviewFinding,
  type CodeReviewReport,
  type CodeReviewRun,
  type SupervisorAction,
  type SupervisorConfig,
  type SupervisorMessage,
  type SupervisorProposal,
  type SupervisorState,
  type SupervisorTrigger,
} from '../src/supervisor-types.ts'

const MAX_MESSAGES = 100
const MAX_REVIEWS = 50
const MAX_OUTPUT = 64_000
const TURN_TIMEOUT_MS = 5 * 60_000
const SUPERVISOR_SOURCE = { kind: 'agent' as const, id: 'supervisor', label: '主管' }
const CONTEXT_DIR_NAME = 'context'
const CONTEXT_TASKS_DIR_NAME = 'tasks'
const CONTEXT_SUMMARY_REL = `${CONTEXT_DIR_NAME}/board-summary.json`
const SAFE_TASK_ID_RE = /^[A-Za-z0-9._-]+$/

const samePath = (a: string, b: string) =>
  process.platform === 'win32' ? normalize(a).toLowerCase() === normalize(b).toLowerCase() : normalize(a) === normalize(b)
const messageText = (error: unknown) => (error instanceof Error ? error.message.slice(0, 2000) : '主管服务操作失败。')
const statusLabel = (status: Status) => STATUSES.find((entry) => entry.id === status)?.label ?? status
const shortSha256 = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 8)
const isPathInside = (parentDir: string, targetPath: string) => {
  const rel = relative(resolve(parentDir), resolve(targetPath))
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function safeTaskFileName(taskId: string, usedNames: Set<string>): string {
  const normalizedKey = (name: string) => (process.platform === 'win32' ? name.toLowerCase() : name)
  if (SAFE_TASK_ID_RE.test(taskId) && taskId !== '.' && taskId !== '..') {
    const direct = `${taskId}.json`
    const key = normalizedKey(direct)
    if (!usedNames.has(key)) {
      usedNames.add(key)
      return direct
    }
  }
  const hashed = `task-${createHash('sha256').update(taskId).digest('hex').slice(0, 16)}.json`
  usedNames.add(normalizedKey(hashed))
  return hashed
}

async function writeJsonAtomic(filePath: string, payload: string): Promise<void> {
  const temporary = `${filePath}.${randomUUID()}.tmp`
  try {
    const file = await open(temporary, 'wx', 0o600)
    try {
      await file.writeFile(payload, 'utf8')
      await file.sync()
    } finally {
      await file.close()
    }
    await rename(temporary, filePath)
  } finally {
    await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
  }
}

const promptShortcutSchema = z.object({
  title: z.string().trim().min(1, '请输入提示词标题。').max(MAX_SUPERVISOR_PROMPT_TITLE, `标题不能超过 ${MAX_SUPERVISOR_PROMPT_TITLE} 个字。`),
  prompt: z.string().min(1).max(MAX_SUPERVISOR_PROMPT_LENGTH).refine((value) => value.trim().length > 0, '请输入提示词内容。'),
}).strict()

export const supervisorConfigPatchSchema = z.object({
  enabled: z.boolean().optional(),
  model: z.string().trim().refine(isValidModelId, '主管模型标识无效。').optional(),
  reviewerModel: z.string().trim().refine(isValidModelId, '审查模型标识无效。').optional(),
  autoReviewOnInReview: z.boolean().optional(),
  maxReworkCycles: z.number().int().min(1).max(10).optional(),
  addPromptShortcut: promptShortcutSchema.optional(),
  removePromptShortcutId: z.string().uuid().optional(),
}).strict()

export const supervisorChatSchema = z.object({
  message: z.string().trim().min(1, '请输入要发送给主管的消息。').max(10_000),
  taskId: z.string().trim().min(1).max(100).optional(),
}).strict()

export const supervisorResetSchema = z.object({
  clearMessages: z.boolean().optional(),
}).strict()

const supervisorMoveTarget = z.enum(['saved', 'todo', 'in_progress', 'in_review', 'in_acceptance'])

const supervisorTurnResponseSchema = z.object({
  reply: z.string().trim().min(1).max(20_000),
  needsAttention: z.boolean().optional(),
  actions: z.array(z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('move_task'),
      taskId: z.string().trim().min(1).max(100),
      to: supervisorMoveTarget,
      reason: z.string().trim().min(1).max(500),
    }),
    z.object({
      kind: z.literal('comment'),
      taskId: z.string().trim().min(1).max(100),
      text: z.string().trim().min(1).max(4_000),
    }),
  ])).max(20).optional(),
  proposals: z.array(z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('optimize_task'),
      taskId: z.string().trim().min(1).max(100),
      summary: z.string().trim().min(1).max(500),
      title: z.string().trim().min(1).max(100).optional(),
      description: z.string().max(10_000).optional(),
      checklist: z.array(z.string().trim().min(1).max(MAX_CHECKLIST_TEXT)).max(MAX_CHECKLIST_ITEMS).optional(),
    }),
    z.object({
      kind: z.literal('create_task'),
      projectId: z.string().trim().min(1).max(100),
      summary: z.string().trim().min(1).max(500),
      title: z.string().trim().min(1).max(100),
      description: z.string().max(10_000).optional(),
      targetStatus: z.enum(['saved', 'todo']).optional(),
      urgency: z.enum(['relaxed', 'normal', 'urgent']).optional(),
      modelId: z.string().trim().refine(isValidModelId).optional(),
      checklist: z.array(z.string().trim().min(1).max(MAX_CHECKLIST_TEXT)).max(MAX_CHECKLIST_ITEMS).optional(),
    }),
  ])).max(10).optional(),
})

const reviewFindingSchema = z.object({
  severity: z.enum(['blocker', 'major', 'minor', 'suggestion']),
  file: z.string().trim().max(500).optional(),
  line: z.union([z.string().trim().max(50), z.number().transform((value) => String(value))]).optional(),
  issue: z.string().trim().min(1).max(2000),
  suggestion: z.string().trim().min(1).max(2000),
})

const codeReviewReportSchema = z.object({
  verdict: z.enum(['pass', 'changes_requested']),
  summary: z.string().trim().min(1).max(4000),
  findings: z.array(reviewFindingSchema).max(50).default([]),
  verificationNotes: z.string().trim().max(4000).optional(),
})

interface PersistedSupervisor {
  config: SupervisorConfig
  threadId?: string
  effectiveModel?: string
  unreadCount: number
  messages: SupervisorMessage[]
  reviews: CodeReviewRun[]
  reworkCounts: Record<string, number>
}

const persistedSchema = z.object({
  config: z.object({
    enabled: z.boolean(),
    model: z.string(),
    reviewerModel: z.string(),
    autoReviewOnInReview: z.boolean(),
    maxReworkCycles: z.number().int().min(1).max(10),
    promptShortcuts: z.array(promptShortcutSchema.extend({ id: z.string().uuid() })).max(MAX_SUPERVISOR_PROMPT_SHORTCUTS).default([]),
  }),
  threadId: z.string().optional(),
  effectiveModel: z.string().optional(),
  unreadCount: z.number().int().min(0),
  messages: z.array(z.any()),
  reviews: z.array(z.any()),
  reworkCounts: z.record(z.string(), z.number().int().min(0)).default({}),
})

const CHAT_TRANSITIONS: Record<Status, Status[]> = {
  saved: ['todo'],
  todo: ['saved'],
  in_progress: ['todo', 'in_review', 'in_acceptance'],
  in_review: ['todo', 'in_acceptance'],
  in_acceptance: [],
  done: [],
}

const RUN_COMPLETED_TRANSITIONS: Record<Status, Status[]> = {
  saved: [],
  todo: [],
  in_progress: ['todo', 'in_review', 'in_acceptance'],
  in_review: [],
  in_acceptance: [],
  done: [],
}

const REVIEW_COMPLETED_TRANSITIONS: Record<Status, Status[]> = {
  saved: [],
  todo: [],
  in_progress: [],
  in_review: ['todo', 'in_acceptance'],
  in_acceptance: [],
  done: [],
}

export function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim()
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  if (fenced) {
    try { return JSON.parse(fenced[1].trim()) } catch { /* 继续尝试其他提取方式 */ }
  }
  try { return JSON.parse(trimmed) } catch { /* 尝试从正文中提取最外层 JSON 对象 */ }
  let depth = 0
  let start = -1
  let inString = false
  let escaped = false
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') { inString = true; continue }
    if (ch === '{') {
      if (depth === 0) start = i
      depth++
    } else if (ch === '}') {
      depth--
      if (depth === 0 && start >= 0) {
        const candidate = trimmed.slice(start, i + 1)
        try { return JSON.parse(candidate) } catch { start = -1 }
      }
    }
  }
  return undefined
}

const SUPERVISOR_SYSTEM_INSTRUCTIONS = [
  '你是 Kanban 看板的全局「主管 Agent」，负责统筹所有项目任务进度、优化任务需求/验收清单、研判执行与审查结果、统一决定卡片状态流转，并向人工汇报和提醒。',
  '核心职责边界（必须严格遵守）：',
  '1. 你永远工作在只读模式，不修改任何代码文件，也不启动执行或自动返工；需要返工时，只移动卡片、转述清晰的修改清单并提醒人工确认后再启动执行。',
  '2. 你永远不能将任务标记为「已完成 (done)」，最终验收和完成归人工专属。',
  '3. 你永远不能悄悄覆写任务原始描述或验收清单；如需优化需求/验收清单或拆分新任务，请通过 proposals 给出提案，等待人工一键采纳。',
  '4. 只有你负责移卡：执行 Agent 只干活，审查 Agent 只做只读代码审查。「进行中 (in_progress)」仅代表正在执行的任务且全局最多 3 个；所有被打回、中断或暂停执行的任务都必须退回「待办 (todo)」排队，不可直接塞进「进行中」。',
  '5. 看板只读快照位置与按需读取规则（所有路径均相对于当前只读工作目录）：',
  `   - \`${CONTEXT_SUMMARY_REL}\`：当前全部项目列表（含 id、name、path）与全部任务精简索引（含状态、紧急度、验收进度、最近执行/审查状态、返工次数及 detailFile 路径）。`,
  `   - \`${CONTEXT_DIR_NAME}/${CONTEXT_TASKS_DIR_NAME}/<文件名>.json\`：单个任务的完整描述、验收清单、最近动态、最近执行与代码审查摘要（当本轮聚焦该任务时还包含 projectGitSummary）。`,
  '   - 服务端会在每轮对话前刷新上述只读快照并在消息开头提供 `[看板快照: <版本>]`；若本轮聚焦了具体任务，还会提供 `[聚焦任务: <任务ID> -> <文件路径>]`。',
  '   - 若用户消息无需看板状态（例如打招呼、连通性测试、纯概念咨询），不要读取任何文件，直接按 JSON 格式回复。',
  '   - 若涉及查询项目 ID、任务列表、任务状态、任务详情，或执行移卡/建卡/优化提案：只要尚未读取过本轮 `[看板快照]` 对应版本，就必须先只读查看最新快照文件，严禁凭旧记忆或猜测编造 projectId、taskId 或状态。',
  '   - 若本轮为自动事件（run_completed / review_completed），核心事实已随消息提供，可直接研判，仅在确需核对其他任务时再读快照。',
  '6. 人工对话处理原则：若用户要求移动卡片且符合边界，可在 actions 中执行；若用户要求优化任务描述/验收清单或拆分/创建新任务，请放在 proposals 中供用户一键采纳。',
  '7. 必须且仅输出一个合法的 JSON 对象（可用 ```json 代码块包裹），不要输出多余解释；字段结构：',
  '{',
  '  "reply": "给用户看的简洁中文回复/播报（必填）",',
  '  "needsAttention": true/false（是否需要人工关注或拍板，可选）,',
  '  "actions": [',
  '    { "kind": "move_task", "taskId": "KB-001", "to": "in_review" | "in_acceptance" | "in_progress" | "todo" | "saved", "reason": "简明依据" },',
  '    { "kind": "comment", "taskId": "KB-001", "text": "写入任务动态的摘要或转述意见" }',
  '  ],',
  '  "proposals": [',
  '    { "kind": "optimize_task", "taskId": "KB-001", "summary": "优化说明", "title": "可选新标题", "description": "可选完整新描述", "checklist": ["可选新验收条件"] },',
  '    { "kind": "create_task", "projectId": "项目ID", "summary": "拆卡原因", "title": "任务标题", "description": "任务描述", "targetStatus": "todo" | "saved", "urgency": "normal" | "urgent" | "relaxed", "checklist": ["验收条件"] }',
  '  ]',
  '}',
  '不需要执行动作或提案时，actions 和 proposals 均传空数组 []。',
].join('\n')

const REVIEWER_SYSTEM_INSTRUCTIONS = [
  '你是专职的「代码审查 Agent」。你只负责在只读模式下审查指定任务的代码改动与实现质量，不修改文件，不移动看板卡片，不决定任务调度。',
  '请重点核查：需求与验收条件是否全部覆盖、逻辑漏洞与边界条件、错误处理与并发/状态一致性、安全与权限边界、不必要的改动或遗留问题。',
  '必须且仅输出一个合法的 JSON 对象（可用 ```json 代码块包裹），格式如下：',
  '{',
  '  "verdict": "pass" | "changes_requested",',
  '  "summary": "中文总体审查结论",',
  '  "findings": [',
  '    { "severity": "blocker" | "major" | "minor" | "suggestion", "file": "可选相对路径", "line": "可选行号", "issue": "具体问题描述", "suggestion": "具体修改建议" }',
  '  ],',
  '  "verificationNotes": "可选：测试/验证覆盖度观察"',
  '}',
  '规则：只要存在 blocker 或 major 问题，verdict 必须为 "changes_requested"；无阻塞/严重问题时 verdict 为 "pass"。',
].join('\n')

export class SupervisorService {
  private directory: string
  private board: BoardStore
  private codex?: CodexService
  private connect: CodexConnector
  private state: PersistedSupervisor
  private saveQueue: Promise<unknown> = Promise.resolve()
  private supervisorQueue: Promise<unknown> = Promise.resolve()
  private proposalQueue: Promise<unknown> = Promise.resolve()
  private activeReviewTasks = new Set<string>()
  private activeConnections = new Set<CodexConnection>()
  private activeTurns = new Set<(error: Error) => void>()
  private jobs = new Set<Promise<void>>()
  private busy = false
  private activeReason?: string
  private closing = false
  private turnTimeoutMs: number
  private lastSyncedSummaryHash?: string
  private lastSyncedTaskHashes = new Map<string, string>()

  private constructor(
    directory: string,
    board: BoardStore,
    state: PersistedSupervisor,
    codex?: CodexService,
    connect: CodexConnector = CodexRpc.connect,
    turnTimeoutMs = TURN_TIMEOUT_MS,
  ) {
    this.directory = directory
    this.board = board
    this.state = state
    this.codex = codex
    this.connect = connect
    this.turnTimeoutMs = turnTimeoutMs
  }

  static async open(
    directory: string,
    board: BoardStore,
    options: { codex?: CodexService; connect?: CodexConnector; turnTimeoutMs?: number } = {},
  ) {
    const dir = join(directory, 'supervisor')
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
      for (const review of state.reviews) {
        if (review.status === 'running') {
          review.status = 'failed'
          review.error = '服务已重启，代码审查会话未完成，请重新发起审查。'
          review.updatedAt = Date.now()
          recovered = true
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new Error('主管 Agent 状态文件损坏，已停止启动以避免覆盖。', { cause: error })
      }
    }
    const service = new SupervisorService(dir, board, state, options.codex, options.connect ?? CodexRpc.connect, options.turnTimeoutMs ?? TURN_TIMEOUT_MS)
    if (recovered) await service.persist()
    options.codex?.setOnRunFinished((run) => service.onWorkerRunFinished(run))
    return service
  }

  private persist(): Promise<void> {
    const snapshot = structuredClone(this.state)
    const result = this.saveQueue.then(async () => {
      const temporary = join(this.directory, `${randomUUID()}.tmp`)
      try {
        const file = await open(temporary, 'wx', 0o600)
        try { await file.writeFile(JSON.stringify(snapshot, null, 2)); await file.sync() } finally { await file.close() }
        await rename(temporary, join(this.directory, 'state.json'))
      } finally {
        await unlink(temporary).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error })
      }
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

  async updateConfig(input: unknown): Promise<SupervisorState> {
    const parsed = supervisorConfigPatchSchema.safeParse(input)
    if (!parsed.success) throw new BoardError(400, 'supervisor_config', parsed.error.issues[0]?.message ?? '主管配置参数无效。')
    const { addPromptShortcut, removePromptShortcutId, ...patch } = parsed.data
    const modelChanged = patch.model !== undefined && patch.model !== this.state.config.model
    let promptShortcuts = this.state.config.promptShortcuts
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
    this.state.config = { ...this.state.config, ...patch, promptShortcuts }
    // 切换主管模型时清空旧 threadId，确保下一轮按新模型建立线程。
    if (modelChanged) {
      this.state.threadId = undefined
      this.state.effectiveModel = undefined
    }
    await this.persist()
    return this.snapshot()
  }

  async markRead(): Promise<SupervisorState> {
    if (this.state.unreadCount > 0) {
      this.state.unreadCount = 0
      await this.persist()
    }
    return this.snapshot()
  }

  async reset(input: unknown = {}): Promise<SupervisorState> {
    const parsed = supervisorResetSchema.safeParse(input)
    if (!parsed.success) throw new BoardError(400, 'supervisor_reset', '重置参数无效。')
    if (this.busy) throw new BoardError(409, 'supervisor_busy', '主管正在处理当前轮次，请稍后再重置会话。')
    const hadThread = Boolean(this.state.threadId)
    this.state.threadId = undefined
    this.state.effectiveModel = undefined
    if (parsed.data.clearMessages) {
      this.state.messages = []
      this.state.unreadCount = 0
    } else if (hadThread) {
      this.pushMessage({
        id: randomUUID(),
        role: 'system',
        text: '已开启新对话，后续消息将建立新的主管会话线程（历史记录已保留在上方）。',
        createdAt: Date.now(),
      }, false)
    }
    await this.persist()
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
    this.pushMessage(userMessage, false)
    await this.persist()
    this.enqueueSupervisorTurn('chat', taskId ? `正在处理关于 ${taskId} 的对话` : '正在回复你的消息', async () => {
      const prompt = await this.buildChatPrompt(message, taskId)
      return { prompt, taskId }
    })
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
        this.pushMessage({
          id: randomUUID(),
          role: 'supervisor',
          trigger: 'run_completed',
          taskId: run.taskId,
          text: staleReason,
          createdAt: Date.now(),
          needsAttention: true,
        }, true)
        await this.persist()
        return null
      }
      const prompt = await this.buildRunCompletedPrompt(run)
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
    void this.startCodeReview(taskId).catch((error) => {
      if (error instanceof BoardError && error.code === 'review_busy') return
      if (this.closing) return
      this.pushMessage({
        id: randomUUID(),
        role: 'system',
        trigger: 'review_completed',
        taskId,
        text: `自动启动 ${taskId} 代码审查失败：${messageText(error)}`,
        createdAt: Date.now(),
        needsAttention: true,
        error: messageText(error),
      }, true)
      void this.persist()
    })
  }

  async startCodeReview(taskId: string): Promise<CodeReviewRun> {
    if (this.closing) throw new BoardError(503, 'closed', '服务正在关闭。')
    if (this.activeReviewTasks.has(taskId)) {
      throw new BoardError(409, 'review_busy', '该任务已有正在进行的代码审查，请等待本轮完成。')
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
      const cwd = await this.validDirectory(project.path)
      if (this.closing) throw new BoardError(503, 'closed', '服务正在关闭。')
      const now = Date.now()
      const review: CodeReviewRun = {
        id: randomUUID(),
        taskId: task.id,
        projectId: project.id,
        taskVersion: task.version ?? 1,
        title: task.title,
        cwd,
        model: this.state.config.reviewerModel,
        status: 'running',
        createdAt: now,
        updatedAt: now,
        output: '',
      }
      this.state.reviews = [review, ...this.state.reviews].slice(0, MAX_REVIEWS)
      await this.persist()
      this.track(this.executeCodeReview(review.id, task, cwd))
      return structuredClone(review)
    } catch (error) {
      this.activeReviewTasks.delete(taskId)
      throw error
    }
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
          if (found.title) task.title = found.title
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
          while (draft.tasks.some((entry) => entry.id === `KB-${String(number).padStart(3, '0')}`)) number++
          const id = `KB-${String(number).padStart(3, '0')}`
          const targetStatus = found.targetStatus === 'saved' ? 'saved' : 'todo'
          const modelId = found.modelId && isValidModelId(found.modelId) ? found.modelId : 'default'
          const urgency: Urgency = found.urgency ?? 'normal'
          draft.tasks.unshift({
            id,
            title: found.title ?? '主管建议任务',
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
              id: randomUUID(),
              kind: 'created',
              text: `人工采纳主管建议，创建任务并进入「${statusLabel(targetStatus)}」：${found.summary}`,
              createdAt: now,
            }],
          })
          draft.nextNumber = number + 1
          createdTaskId = id
        }
      }, proposalId)
      found.status = 'applied'
      if (createdTaskId) found.appliedTaskId = createdTaskId
      await this.persist()
      return { state: this.snapshot(), board: updatedBoard }
    })
  }

  dismissProposal(proposalId: string): Promise<SupervisorState> {
    return this.serialProposal(async () => {
      const found = this.findProposal(proposalId)
      if (!found) throw new BoardError(404, 'proposal', '主管提案不存在。')
      if (found.status !== 'pending') throw new BoardError(409, 'proposal_state', '该提案已处理。')
      found.status = 'dismissed'
      await this.persist()
      return this.snapshot()
    })
  }

  prepareRestart() {
    if (this.busy || this.activeReviewTasks.size > 0 || this.jobs.size > 0) {
      throw new BoardError(409, 'supervisor_active', '存在正在运行的主管研判或代码审查会话，请稍候完成后再重启。')
    }
    this.closing = true
  }

  cancelRestart() {
    this.closing = false
  }

  async waitIdle(): Promise<void> {
    while (true) {
      const pending = [...this.jobs]
      await this.supervisorQueue
      await this.proposalQueue
      await Promise.allSettled(pending)
      await this.saveQueue
      if (this.jobs.size === 0 && !this.busy) break
    }
  }

  async close(): Promise<void> {
    this.closing = true
    const aborts = [...this.activeTurns]
    this.activeTurns.clear()
    for (const abort of aborts) abort(new Error('看板服务正在关闭，已取消本轮只读会话。'))
    const connections = [...this.activeConnections]
    this.activeConnections.clear()
    await Promise.allSettled(connections.map((rpc) => rpc.close()))
    await Promise.allSettled([this.supervisorQueue, this.proposalQueue, ...this.jobs, this.saveQueue])
  }

  private findProposal(proposalId: string): SupervisorProposal | undefined {
    for (const message of this.state.messages) {
      const proposal = message.proposals?.find((entry) => entry.id === proposalId)
      if (proposal) return proposal
    }
    return undefined
  }

  private pushMessage(message: SupervisorMessage, incrementUnread: boolean) {
    this.state.messages = [...this.state.messages, message].slice(-MAX_MESSAGES)
    if (incrementUnread) this.state.unreadCount += 1
  }

  private async validDirectory(path: string): Promise<string> {
    if (!isAbsolute(path) || dirname(resolve(path)) === resolve(path)) {
      throw new BoardError(400, 'codex_path', '请选择已有项目的绝对目录，不允许使用磁盘根目录。')
    }
    let canonical: string
    try {
      canonical = await realpath(path)
      if (!(await stat(canonical)).isDirectory()) throw new Error()
    } catch {
      throw new BoardError(400, 'codex_path', '项目目录不存在或不可访问。')
    }
    if (!samePath(canonical, resolve(path))) {
      throw new BoardError(400, 'codex_path', '项目路径包含链接或 junction，请使用真实目录。')
    }
    return canonical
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
      }
    } | null>,
  ) {
    const job = this.supervisorQueue.then(async () => {
      if (this.closing) return
      this.busy = true
      this.activeReason = reason
      let prepared: Awaited<ReturnType<typeof prepare>> = null
      try {
        prepared = await prepare()
        if (!prepared || this.closing) return
        const cwd = await realpath(this.directory)
        const result = await this.runReadOnlyTurn({
          cwd,
          model: this.state.config.model,
          resumeThreadId: this.state.threadId,
          allowFallbackToNewThread: true,
          developerInstructions: SUPERVISOR_SYSTEM_INSTRUCTIONS,
          prompt: prepared.prompt,
        })
        if (this.closing) return
        this.state.threadId = result.threadId
        this.state.effectiveModel = result.effectiveModel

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
          const outcome = await this.executeSupervisorActions(trigger, parsed.data.actions ?? [], prepared.guard)
          appliedActions = outcome.applied
          movedToReviewTaskIds = outcome.movedToReviewTaskIds
          if (outcome.staleNotice) {
            replyText = `${replyText}\n\n（注意：${outcome.staleNotice}）`
            needsAttention = true
          }
          proposals = this.sanitizeProposals(parsed.data.proposals ?? [])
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
        this.pushMessage(supervisorMessage, trigger !== 'chat' || needsAttention)
        await this.persist()

        if (trigger === 'run_completed' || trigger === 'chat') {
          for (const reviewTaskId of movedToReviewTaskIds) {
            this.maybeAutoStartReview(reviewTaskId)
          }
        }
      } catch (error) {
        if (this.closing) return
        const text = messageText(error)
        this.pushMessage({
          id: randomUUID(),
          role: 'system',
          trigger,
          taskId: prepared?.taskId,
          text: `主管本轮处理失败：${text}`,
          createdAt: Date.now(),
          needsAttention: true,
          error: text,
        }, true)
        await this.persist()
      } finally {
        this.busy = false
        this.activeReason = undefined
      }
    })
    this.supervisorQueue = job.catch(() => undefined)
    this.track(job)
  }

  private async executeCodeReview(reviewId: string, task: Task, cwd: string) {
    try {
      const prompt = await this.buildCodeReviewPrompt(task, cwd)
      const result = await this.runReadOnlyTurn({
        cwd,
        model: this.state.config.reviewerModel,
        allowFallbackToNewThread: false,
        developerInstructions: REVIEWER_SYSTEM_INSTRUCTIONS,
        prompt,
      })
      const parsedRaw = extractJsonObject(result.output)
      const parsed = codeReviewReportSchema.safeParse(parsedRaw)
      let report: CodeReviewReport
      if (parsed.success) {
        const findings = parsed.data.findings as CodeReviewFinding[]
        const hasSevereFinding = findings.some((item) => item.severity === 'blocker' || item.severity === 'major')
        const inconsistentPass = parsed.data.verdict === 'pass' && hasSevereFinding
        report = {
          verdict: inconsistentPass ? 'changes_requested' : parsed.data.verdict,
          summary: inconsistentPass
            ? `【服务端一致性校正：审查结果包含阻塞/严重级别问题，已强制判定为需修改】${parsed.data.summary}`
            : parsed.data.summary,
          findings,
          verificationNotes: parsed.data.verificationNotes,
        }
      } else {
        report = {
          verdict: 'changes_requested',
          summary: '代码审查 Agent 未返回标准结构化 JSON 结论，请查看原始审查输出并人工复核。',
          findings: [{
            severity: 'major',
            issue: '审查输出格式异常，无法自动确认通过。',
            suggestion: '请检查代码审查原始输出，或重新运行一次代码审查。',
          }],
          verificationNotes: result.output.slice(0, 2000),
        }
      }

      const review = this.state.reviews.find((entry) => entry.id === reviewId)
      if (review) {
        review.status = 'completed'
        review.threadId = result.threadId
        review.effectiveModel = result.effectiveModel
        review.output = result.output.slice(0, MAX_OUTPUT)
        review.report = report
        review.updatedAt = Date.now()
      }
      await this.persist()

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
                : undefined
          if (staleReason) {
            this.pushMessage({
              id: randomUUID(),
              role: 'supervisor',
              trigger: 'review_completed',
              taskId: task.id,
              text: staleReason,
              createdAt: Date.now(),
              needsAttention: true,
            }, true)
            await this.persist()
            return null
          }
          const supervisorPrompt = await this.buildReviewCompletedPrompt(reviewSnapshot)
          return {
            prompt: supervisorPrompt,
            taskId: task.id,
            guard: {
              scopedTaskId: task.id,
              expectedVersion: reviewSnapshot.taskVersion,
              expectedStatus: 'in_review' as Status,
              expectedReviewId: reviewSnapshot.id,
            },
          }
        })
      }
    } catch (error) {
      const text = messageText(error)
      const review = this.state.reviews.find((entry) => entry.id === reviewId)
      if (review) {
        review.status = 'failed'
        review.error = text
        review.updatedAt = Date.now()
      }
      if (!this.closing) {
        this.pushMessage({
          id: randomUUID(),
          role: 'system',
          trigger: 'review_completed',
          taskId: task.id,
          text: `${task.id} 只读代码审查失败：${text}`,
          createdAt: Date.now(),
          needsAttention: true,
          error: text,
        }, true)
      }
      await this.persist()
    } finally {
      this.activeReviewTasks.delete(task.id)
    }
  }

  private async runReadOnlyTurn(options: {
    cwd: string
    model: string
    resumeThreadId?: string
    allowFallbackToNewThread: boolean
    developerInstructions: string
    prompt: string
  }): Promise<{ threadId: string; effectiveModel: string; output: string }> {
    let rpc: CodexConnection | undefined
    let activeThreadId = options.resumeThreadId
    let turnId: string | undefined
    let output = ''
    let settled = false
    let turnFailure: Error | undefined

    let resolveTurn!: () => void
    let rejectTurn!: (error: Error) => void
    const turnDone = new Promise<void>((resolvePromise, rejectPromise) => {
      resolveTurn = resolvePromise
      rejectTurn = rejectPromise
    })
    // 提前挂载 noop catch，避免 connect/初始化阶段断连触发未处理的 Promise Rejection。
    turnDone.catch(() => {})

    const finishOk = () => {
      if (!settled) { settled = true; resolveTurn() }
    }
    const finishErr = (error: Error) => {
      if (!settled) { settled = true; turnFailure = error; rejectTurn(error) }
    }

    const onMessage = (message: RpcMessage) => {
      // 主管和审查 Agent 严禁提权审批，任何审批请求一律拒绝。
      if (message.id !== undefined) {
        rpc?.reject(message.id)
        return
      }
      const params = message.params ?? {}
      if (!activeThreadId || params.threadId !== activeThreadId) return
      const eventTurnId = params.turnId ?? params.turn?.id
      if (message.method === 'turn/started') {
        if (typeof eventTurnId === 'string' && !turnId) turnId = eventTurnId
        return
      }
      if (turnId && eventTurnId && eventTurnId !== turnId) return
      if (message.method === 'item/completed') {
        const item = params.item
        if (item?.type === 'agentMessage' && typeof item.text === 'string') {
          output = (output + (output ? '\n\n' : '') + item.text).slice(0, MAX_OUTPUT)
        }
      }
      if (message.method === 'turn/completed') {
        const status = params.turn?.status
        if (status === 'completed') finishOk()
        else finishErr(new Error(params.turn?.error?.message ?? `只读会话未正常完成（状态：${status ?? 'unknown'}）。`))
      }
    }

    this.activeTurns.add(finishErr)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      if (this.closing) throw new Error('看板服务正在关闭，未启动只读会话。')
      rpc = await this.connect(options.cwd, onMessage, (error) => finishErr(error))
      this.activeConnections.add(rpc)
      if (turnFailure) throw turnFailure
      const startParams = {
        cwd: options.cwd,
        model: options.model === 'default' ? null : options.model,
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandbox: 'read-only',
        developerInstructions: options.developerInstructions,
        config: {
          'sandbox_workspace_write.network_access': false,
          'sandbox_workspace_write.writable_roots': [],
          'sandbox_workspace_write.exclude_tmpdir_env_var': true,
          'sandbox_workspace_write.exclude_slash_tmp': true,
        },
      }
      let threadResult: any
      if (activeThreadId) {
        try {
          threadResult = await rpc.request('thread/resume', { threadId: activeThreadId, ...startParams })
        } catch (error) {
          if (!options.allowFallbackToNewThread || this.closing || turnFailure) throw error
          activeThreadId = undefined
          threadResult = await rpc.request('thread/start', { ephemeral: false, ...startParams })
        }
      } else {
        threadResult = await rpc.request('thread/start', { ephemeral: !options.allowFallbackToNewThread, ...startParams })
      }
      const sandbox = threadResult.sandbox ?? threadResult.sandboxPolicy
      if (
        !threadResult.thread?.id ||
        !samePath(threadResult.cwd ?? '', options.cwd) ||
        threadResult.approvalPolicy !== 'never' ||
        threadResult.approvalsReviewer !== 'user' ||
        sandbox?.type !== 'readOnly' ||
        sandbox?.networkAccess !== false ||
        typeof threadResult.model !== 'string' ||
        (options.model !== 'default' && threadResult.model !== options.model)
      ) {
        throw new Error('只读会话权限核验失败（模型、目录或只读边界与请求不符），未发送消息。')
      }
      activeThreadId = threadResult.thread.id
      const effectiveModel = threadResult.model
      if (turnFailure) throw turnFailure
      const started = await rpc.request('turn/start', {
        threadId: activeThreadId,
        cwd: options.cwd,
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandboxPolicy: { type: 'readOnly', networkAccess: false },
        input: [{ type: 'text', text: options.prompt }],
      })
      if (typeof started.turn?.id === 'string') turnId = started.turn.id
      timer = setTimeout(() => finishErr(new Error('只读会话等待响应超时。')), this.turnTimeoutMs)
      await turnDone
      return { threadId: activeThreadId!, effectiveModel, output }
    } finally {
      this.activeTurns.delete(finishErr)
      if (timer) clearTimeout(timer)
      if (rpc) {
        this.activeConnections.delete(rpc)
        await rpc.close().catch(() => {})
      }
    }
  }

  private async executeSupervisorActions(
    trigger: SupervisorTrigger,
    actions: NonNullable<z.infer<typeof supervisorTurnResponseSchema>['actions']>,
    guard?: {
      scopedTaskId: string
      expectedVersion: number
      expectedStatus: Status
      expectedRunId?: string
      expectedReviewId?: string
    },
  ): Promise<{ applied: SupervisorAction[]; movedToReviewTaskIds: string[]; staleNotice?: string }> {
    if (!actions.length) return { applied: [], movedToReviewTaskIds: [] }
    const allowedMap = trigger === 'chat'
      ? CHAT_TRANSITIONS
      : trigger === 'run_completed'
        ? RUN_COMPLETED_TRANSITIONS
        : REVIEW_COMPLETED_TRANSITIONS

    const applied: SupervisorAction[] = []
    const movedToReviewTaskIds: string[] = []
    const reworkOps: Array<{ taskId: string; op: 'inc' | 'clear' }> = []
    let staleNotice: string | undefined

    await this.board.mutate(undefined, (draft) => {
      if (guard) {
        const guardedTask = draft.tasks.find((entry) => entry.id === guard.scopedTaskId)
        const newerRun = guard.expectedRunId && this.codex && this.codex.list(guard.scopedTaskId)[0]?.id !== guard.expectedRunId
        const newerReview = guard.expectedReviewId && this.state.reviews.find((entry) => entry.taskId === guard.scopedTaskId)?.id !== guard.expectedReviewId
        if (!guardedTask) {
          staleNotice = `任务 ${guard.scopedTaskId} 已不存在，未执行自动流转动作。`
          return
        }
        if (newerRun || newerReview) {
          staleNotice = `任务 ${guard.scopedTaskId} 已有更新的执行/审查记录，已跳过过期的自动流转动作，请人工确认。`
          return
        }
        if (guardedTask.version !== guard.expectedVersion || guardedTask.status !== guard.expectedStatus) {
          staleNotice = `任务 ${guard.scopedTaskId} 在本轮期间已更新（快照版本 v${guard.expectedVersion}，当前版本 v${guardedTask.version} / 状态「${statusLabel(guardedTask.status)}」），已跳过自动移卡，请人工确认。`
          return
        }
      }

      const now = Date.now()
      for (const action of actions) {
        // 自动事件（执行完成/审查完成）严格限制在本轮对应任务内，禁止跨任务移卡或写评论。
        if (guard && action.taskId !== guard.scopedTaskId) continue
        const task = draft.tasks.find((entry) => entry.id === action.taskId)
        if (!task) continue
        if (action.kind === 'move_task') {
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
    })

    for (const item of reworkOps) {
      if (item.op === 'inc') this.state.reworkCounts[item.taskId] = (this.state.reworkCounts[item.taskId] ?? 0) + 1
      else delete this.state.reworkCounts[item.taskId]
    }

    return { applied, movedToReviewTaskIds, staleNotice }
  }

  private sanitizeProposals(
    raw: NonNullable<z.infer<typeof supervisorTurnResponseSchema>['proposals']>,
  ): SupervisorProposal[] {
    const board = this.board.snapshot()
    const proposals: SupervisorProposal[] = []
    const now = Date.now()
    for (const item of raw) {
      if (item.kind === 'optimize_task') {
        const task = board.tasks.find((entry) => entry.id === item.taskId)
        if (!task || task.status === 'done') continue
        if (!item.title && item.description === undefined && !item.checklist) continue
        proposals.push({
          id: randomUUID(),
          kind: 'optimize_task',
          status: 'pending',
          createdAt: now,
          summary: item.summary,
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

  private async safeGitSummary(path?: string): Promise<string> {
    if (!path) return '项目未配置本地目录，无法读取 Git 变更。'
    try {
      const overview = await projectGitOverview(path)
      if (!overview.files.length) return `分支 ${overview.branch}：工作区干净，无任何代码改动（0 个文件变更）。`
      const lines = overview.files.slice(0, 40).map((file) => {
        const staged = file.staged ? `暂存 +${file.staged.added ?? '?'}/-${file.staged.deleted ?? '?'}` : ''
        const unstaged = file.unstaged ? `未暂存 +${file.unstaged.added ?? '?'}/-${file.unstaged.deleted ?? '?'}` : ''
        const kind = file.untracked ? '未跟踪新文件' : [staged, unstaged].filter(Boolean).join('，') || `${file.index}${file.worktree}`
        return `- ${file.path}（${kind}）`
      })
      return `分支 ${overview.branch}：共 ${overview.files.length}${overview.truncated ? '+' : ''} 个变更文件：\n${lines.join('\n')}`
    } catch (error) {
      return `无法读取 Git 状态：${messageText(error)}`
    }
  }

  private async syncSupervisorContext(options: {
    focusedTaskId?: string
    precomputedGitSummary?: { taskId: string; summary: string }
  } = {}): Promise<{ snapshotVersion: string; focusedTaskFile?: string }> {
    const board = this.board.snapshot()
    const boardRevision = board.revision ?? 0
    const runs = this.codex?.listAll() ?? []
    const latestRunByTask = new Map<string, CodexRun>()
    for (const run of runs) if (!latestRunByTask.has(run.taskId)) latestRunByTask.set(run.taskId, run)
    const latestReviewByTask = new Map<string, CodeReviewRun>()
    for (const review of this.state.reviews) if (!latestReviewByTask.has(review.taskId)) latestReviewByTask.set(review.taskId, review)

    let focusedGitSummary: string | undefined
    if (options.precomputedGitSummary) {
      focusedGitSummary = options.precomputedGitSummary.summary
    } else if (options.focusedTaskId) {
      const focusedTask = board.tasks.find((entry) => entry.id === options.focusedTaskId)
      const focusedProject = focusedTask ? taskProject(focusedTask, board.projects) : undefined
      if (focusedTask) focusedGitSummary = await this.safeGitSummary(focusedProject?.path)
    }

    const gitSummaryTaskId = options.precomputedGitSummary?.taskId ?? options.focusedTaskId
    const usedFileNames = new Set<string>()
    const projects = board.projects.map((project) => ({
      id: project.id,
      name: project.name,
      path: project.path || null,
    }))

    const taskSummaries: Array<Record<string, unknown>> = []
    const taskDetailRecords: Array<{ taskId: string; fileName: string; relativePath: string; body: Record<string, unknown> }> = []
    let focusedTaskFile: string | undefined

    for (const task of board.tasks) {
      const project = taskProject(task, board.projects)
      const run = latestRunByTask.get(task.id)
      const review = latestReviewByTask.get(task.id)
      const checked = task.checklist.filter((item) => item.checked).length
      const reworkCount = this.state.reworkCounts[task.id] ?? 0
      const fileName = safeTaskFileName(task.id, usedFileNames)
      const relativePath = `${CONTEXT_DIR_NAME}/${CONTEXT_TASKS_DIR_NAME}/${fileName}`
      if (options.focusedTaskId && task.id === options.focusedTaskId) focusedTaskFile = relativePath

      taskSummaries.push({
        id: task.id,
        title: task.title,
        projectId: task.projectId,
        status: task.status,
        statusLabel: statusLabel(task.status),
        urgency: task.urgency,
        modelId: task.modelId,
        version: task.version ?? 1,
        checklistDone: checked,
        checklistTotal: task.checklist.length,
        latestRun: run ? { id: run.id, status: run.status, permission: run.requested.permission, updatedAt: run.updatedAt } : null,
        latestReview: review ? { id: review.id, status: review.status, verdict: review.report?.verdict ?? null, updatedAt: review.updatedAt } : null,
        reworkCount,
        detailFile: relativePath,
      })

      const detailBody: Record<string, unknown> = {
        id: task.id,
        title: task.title,
        projectId: task.projectId,
        projectName: project?.name ?? task.projectId,
        projectPath: project?.path || null,
        status: task.status,
        statusLabel: statusLabel(task.status),
        urgency: task.urgency,
        modelId: task.modelId,
        version: task.version ?? 1,
        description: task.description,
        checklist: task.checklist.map((item) => ({ text: item.text, checked: item.checked })),
        recentActivity: task.activity.slice(-12).map((ev) => ({
          kind: ev.kind,
          text: ev.text.slice(0, 1000),
          createdAt: ev.createdAt,
          ...(ev.source ? { source: ev.source.label } : {}),
        })),
        reworkCount,
        latestRun: run ? {
          id: run.id,
          status: run.status,
          permission: run.requested.permission,
          approval: run.requested.approval,
          updatedAt: run.updatedAt,
          ...(run.error ? { error: run.error.slice(0, 1000) } : {}),
          outputExcerpt: (run.output || '').slice(0, 4000),
        } : null,
        latestReview: review ? {
          id: review.id,
          status: review.status,
          updatedAt: review.updatedAt,
          ...(review.error ? { error: review.error.slice(0, 1000) } : {}),
          report: review.report ? {
            verdict: review.report.verdict,
            summary: review.report.summary.slice(0, 2000),
            findings: review.report.findings.slice(0, 30).map((item) => ({
              severity: item.severity,
              ...(item.file ? { file: item.file } : {}),
              ...(item.line ? { line: item.line } : {}),
              issue: item.issue.slice(0, 1000),
              suggestion: item.suggestion.slice(0, 1000),
            })),
            ...(review.report.verificationNotes ? { verificationNotes: review.report.verificationNotes.slice(0, 2000) } : {}),
          } : null,
        } : null,
      }
      if (gitSummaryTaskId && task.id === gitSummaryTaskId && focusedGitSummary !== undefined) {
        detailBody.projectGitSummary = focusedGitSummary
      }

      taskDetailRecords.push({ taskId: task.id, fileName, relativePath, body: detailBody })
    }

    const fingerprintInput = JSON.stringify({
      boardRevision,
      projects,
      tasks: taskSummaries,
      details: taskDetailRecords.map((record) => ({ fileName: record.fileName, body: record.body })),
    })
    const snapshotVersion = `r${boardRevision}-${shortSha256(fingerprintInput)}`
    if (this.closing) return { snapshotVersion, focusedTaskFile }

    const contextDir = join(this.directory, CONTEXT_DIR_NAME)
    const tasksDir = join(contextDir, CONTEXT_TASKS_DIR_NAME)
    const summaryPath = join(contextDir, 'board-summary.json')
    await mkdir(tasksDir, { recursive: true })

    const summaryExists = await stat(summaryPath).then((entry) => entry.isFile()).catch(() => false)
    const existingTaskFiles = new Set(await readdir(tasksDir).catch(() => [] as string[]))
    if (!summaryExists) {
      this.lastSyncedSummaryHash = undefined
      this.lastSyncedTaskHashes.clear()
    }

    const expectedFileNames = new Set<string>()
    for (const record of taskDetailRecords) {
      expectedFileNames.add(record.fileName)
      const targetPath = resolve(tasksDir, record.fileName)
      if (!isPathInside(tasksDir, targetPath)) {
        throw new Error(`任务快照路径越界：${record.taskId}`)
      }
      const serialized = JSON.stringify(record.body, null, 2)
      const hash = shortSha256(serialized)
      if (!existingTaskFiles.has(record.fileName) || this.lastSyncedTaskHashes.get(record.fileName) !== hash) {
        await writeJsonAtomic(targetPath, serialized)
        this.lastSyncedTaskHashes.set(record.fileName, hash)
      }
    }

    for (const existing of existingTaskFiles) {
      if (expectedFileNames.has(existing)) continue
      const stalePath = resolve(tasksDir, existing)
      if (!isPathInside(tasksDir, stalePath)) continue
      await unlink(stalePath).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
      })
      this.lastSyncedTaskHashes.delete(existing)
    }

    const summarySerialized = JSON.stringify({
      snapshotVersion,
      boardRevision,
      taskCount: taskSummaries.length,
      projects,
      tasks: taskSummaries,
    }, null, 2)
    const summaryHash = shortSha256(summarySerialized)
    if (!summaryExists || this.lastSyncedSummaryHash !== summaryHash) {
      await writeJsonAtomic(summaryPath, summarySerialized)
      this.lastSyncedSummaryHash = summaryHash
    }

    return { snapshotVersion, focusedTaskFile }
  }

  private async buildChatPrompt(userMessage: string, taskId?: string): Promise<string> {
    const context = await this.syncSupervisorContext({ focusedTaskId: taskId })
    const lines = [`[看板快照: ${context.snapshotVersion}]`]
    if (taskId && context.focusedTaskFile) {
      lines.push(`[聚焦任务: ${taskId} -> ${context.focusedTaskFile}]`)
    } else if (taskId) {
      lines.push(`[聚焦任务: ${taskId}（当前台账中未找到该任务）]`)
    }
    lines.push('', '【用户消息】', userMessage)
    return lines.join('\n')
  }

  private async buildRunCompletedPrompt(run: CodexRun): Promise<string> {
    const board = this.board.snapshot()
    const task = board.tasks.find((entry) => entry.id === run.taskId)
    const project = task ? taskProject(task, board.projects) : undefined
    const gitSummary = await this.safeGitSummary(project?.path ?? run.cwd)
    const context = await this.syncSupervisorContext({
      precomputedGitSummary: { taskId: run.taskId, summary: gitSummary },
    })
    const reworkCount = this.state.reworkCounts[run.taskId] ?? 0
    return [
      `[看板快照: ${context.snapshotVersion}]`,
      '',
      `【自动事件触发：任务执行已结束（run_completed）】`,
      `任务：${run.taskId}（${task?.title ?? run.title}）`,
      `当前状态：${task ? `${task.status}（${statusLabel(task.status)}）` : '未知'} | 已退回返工次数：${reworkCount}`,
      `任务需求：\n${task?.description || '（未填写）'}`,
      `验收清单：\n${task?.checklist.map((item, idx) => `${idx + 1}. [${item.checked ? 'x' : ' '}] ${item.text}`).join('\n') || '（无）'}`,
      '',
      '【硬执行事实】',
      `- 执行状态：${run.status}`,
      `- 请求权限：${run.requested.permission}（审批策略：${run.requested.approval}）`,
      run.error ? `- 错误信息：${run.error}` : '',
      `- 项目 Git 变更事实：\n${gitSummary}`,
      '',
      `【执行 Agent 输出摘要】\n${(run.output || '（无文本输出）').slice(0, 8000)}`,
      '',
      '【主管研判规则】',
      '1. 若执行失败、被中断、有未解报错，或输出明确等待人工决策/补充信息 → move_task 退回 todo（待办排队，释放进行中执行名额），needsAttention=true，清晰总结卡点。',
      '2. 若任务明确要求修改代码，但 Git 零改动 → move_task 退回 todo（释放进行中名额），needsAttention=true，提醒人工检查是否被只读权限拦截或理解偏差。',
      '3. 若产生了实际代码改动且本轮交付完整 → move_task 到 in_review，并说明改动摘要。',
      '4. 若任务属于纯调研、排查发现问题、测试验证等无需改代码的类型，且 Git 零改动、输出结论完整 → 直接 move_task 到 in_acceptance（跳过代码审查），总结结论，并把发现的待修问题作为 create_task proposals 提供给用户一键建卡。',
      '5. 若任务当前已不在 in_progress，则不要重复移卡，仅做简要汇报。严禁移至 done，严禁假设会自动返工。',
    ].filter(Boolean).join('\n')
  }

  private async buildCodeReviewPrompt(task: Task, cwd: string): Promise<string> {
    const runs = this.codex?.list(task.id) ?? []
    const latestRun = runs[0]
    let diffSection = ''
    try {
      const overview = await projectGitOverview(cwd)
      if (!overview.files.length) {
        diffSection = '当前 Git 工作区无变更文件。'
      } else {
        const patches: string[] = []
        let totalChars = 0
        const maxBudget = 40_000
        for (const file of overview.files.slice(0, 20)) {
          if (file.unavailable || totalChars >= maxBudget) continue
          const mode = file.untracked ? 'untracked' : file.worktree !== ' ' ? 'unstaged' : 'staged'
          try {
            const patch = await projectGitPatch(cwd, file.path, mode)
            const chunk = `--- 文件: ${file.path} (${mode}) ---\n${patch.binary ? '[二进制文件]' : patch.patch}`
            const remaining = maxBudget - totalChars
            patches.push(chunk.slice(0, remaining))
            totalChars += Math.min(chunk.length, remaining)
          } catch { /* 跳过无法读取的单文件补丁 */ }
        }
        diffSection = `分支 ${overview.branch}，变更文件数 ${overview.files.length}${overview.truncated ? '+' : ''}：\n${patches.join('\n\n')}`
      }
    } catch (error) {
      diffSection = `无法读取 Git Diff：${messageText(error)}`
    }

    return [
      `【待审查任务：${task.id} ${task.title}】`,
      `项目目录：${cwd}`,
      `任务需求：\n${task.description || '（未填写）'}`,
      `验收清单：\n${task.checklist.map((item, idx) => `${idx + 1}. ${item.text}`).join('\n') || '（无）'}`,
      latestRun ? `\n【最近一次执行 Agent 汇报（${latestRun.status}）】\n${(latestRun.output || '无').slice(0, 6000)}` : '',
      `\n【项目 Git Diff】\n${diffSection}`,
      '',
      '你可以只读检查项目目录中的相关文件上下文来核对调用关系和边界条件，最后严格按 JSON 格式返回审查结果。',
    ].filter(Boolean).join('\n')
  }

  private async buildReviewCompletedPrompt(review: CodeReviewRun): Promise<string> {
    const context = await this.syncSupervisorContext({})
    const board = this.board.snapshot()
    const task = board.tasks.find((entry) => entry.id === review.taskId)
    const reworkCount = this.state.reworkCounts[review.taskId] ?? 0
    const nextReworkCount = reworkCount + (review.report?.verdict === 'changes_requested' ? 1 : 0)
    const reachedLimit = nextReworkCount >= this.state.config.maxReworkCycles

    return [
      `[看板快照: ${context.snapshotVersion}]`,
      '',
      `【自动事件触发：专职代码审查 Agent 已完成审查（review_completed）】`,
      `任务：${review.taskId}（${task?.title ?? review.title}）`,
      `当前状态：${task ? `${task.status}（${statusLabel(task.status)}）` : '未知'}`,
      `历史退回返工次数：${reworkCount}（最大提醒阈值：${this.state.config.maxReworkCycles}）`,
      '',
      `【代码审查 Agent 结构化结论】`,
      JSON.stringify(review.report ?? { verdict: 'changes_requested', summary: review.error ?? '无结论', findings: [] }, null, 2),
      '',
      '【主管闭环处理规则】',
      '1. 审查 Agent 只做审查不移卡，现在由你统筹决定流转与转述：',
      '2. 若 verdict 为 "changes_requested"：',
      '   - 若任务当前在 in_review，必须通过 move_task 将任务退回 todo（待办排队，不能直接退回进行中）；',
      '   - 通过 comment 将审查意见去噪、归类，转述成清晰、可执行、按优先级排列的「返工修改清单」写入任务动态；',
      '   - 设置 needsAttention=true，提醒人工查看返工清单并在待办中确认排队或重新启动执行（绝不自动启动返工）；',
      reachedLimit ? `   - 特别注意：本次退回后已达到或超过最大返工轮次阈值（${this.state.config.maxReworkCycles} 次），请在回复中明确建议人工介入核查方案，避免继续无效循环。` : '',
      '3. 若 verdict 为 "pass"：',
      '   - 若任务当前在 in_review，必须通过 move_task 将任务推进到 in_acceptance；',
      '   - 通过 comment 汇总审查结论以及建议人工最终验收的重点检查项；',
      '   - 设置 needsAttention=true，提醒人工进行最终验收（严禁移至 done）。',
    ].filter(Boolean).join('\n')
  }
}
