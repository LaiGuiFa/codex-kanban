import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { validCoordination, validateCoordinationGraph, type TaskCoordination } from '../src/task-coordination.ts'
import { BoardError, type BoardStore } from './store.ts'
import type { CodexService } from './codex.ts'
import type { SupervisorService } from './supervisor.ts'
import {
  MAX_COMMENT_TEXT,
  MAX_IN_PROGRESS_TASKS,
  pickProjectFields,
  STATUSES,
  TASK_DECISIONS,
  type BoardData,
  type Status,
  type TaskDecision,
  type TrashedTask,
} from '../src/data.ts'

const statusSchema = z.enum(['saved', 'todo', 'in_progress', 'in_review', 'in_acceptance', 'done'])
const decisionSchema = z.enum(['review_pass', 'review_reject', 'acceptance_pass', 'acceptance_reject'])

export function assertOrdinaryTaskMove(from: Status, to: Status): void {
  if (from !== to && (to === 'done' || to === 'in_acceptance' || from === 'in_review' || from === 'in_acceptance')) {
    throw new BoardError(409, 'workflow_decision_required', '待审查与待验收流转必须通过审查/验收确认提交。')
  }
}

const checklistToggleSchema = z.object({
  expectedVersion: z.number().int().positive(),
  operationId: z.uuid(),
}).strict()

const commentCreateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  operationId: z.uuid(),
  text: z.string().trim().min(1, '评论不能为空，请填写内容。').max(MAX_COMMENT_TEXT, `评论不能超过 ${MAX_COMMENT_TEXT} 字。`),
}).strict()

const coordinationUpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  operationId: z.uuid(),
  coordination: z.custom<TaskCoordination>(validCoordination),
}).strict()

const transitionSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('move'),
    expectedVersion: z.number().int().positive(),
    operationId: z.uuid(),
    to: statusSchema,
  }).strict(),
  z.object({
    mode: z.literal('decision'),
    expectedVersion: z.number().int().positive(),
    operationId: z.uuid(),
    decision: decisionSchema,
    note: z.string().max(MAX_COMMENT_TEXT).default(''),
    allowIncomplete: z.boolean().default(false),
  }).strict(),
])

const trashTaskSchema = z.object({
  expectedVersion: z.number().int().positive(),
  operationId: z.uuid(),
}).strict()

const restoreTaskSchema = z.object({
  operationId: z.uuid(),
}).strict()

const purgeTaskSchema = z.object({
  operationId: z.uuid(),
}).strict()

const emptyTrashSchema = z.object({
  operationId: z.uuid(),
}).strict()

function summarizeCoordinationDiff(previous: TaskCoordination | undefined, next: TaskCoordination): string {
  const prev = previous ?? {}
  const changes: string[] = []
  if ((prev.group ?? '') !== (next.group ?? '')) {
    changes.push(`任务组：${prev.group || '无'} → ${next.group || '无'}`)
  }
  if (JSON.stringify(prev.handoff ?? null) !== JSON.stringify(next.handoff ?? null)) {
    const prevReady = prev.handoff?.ready ? '就绪' : '未就绪'
    const nextReady = next.handoff?.ready ? '就绪' : '未就绪'
    const summary = next.handoff?.summary ? `（${next.handoff.summary.slice(0, 120)}）` : ''
    changes.push(`交接状态：${prevReady} → ${nextReady}${summary}`)
  }
  if (JSON.stringify(prev.dependencies ?? []) !== JSON.stringify(next.dependencies ?? [])) {
    const prevMap = new Map((prev.dependencies ?? []).map((d) => [d.taskId, d]))
    const nextMap = new Map((next.dependencies ?? []).map((d) => [d.taskId, d]))
    const depParts: string[] = []
    for (const [id, curr] of nextMap) {
      const old = prevMap.get(id)
      if (!old) depParts.push(`+${id}(${curr.readyWhen})`)
      else if (JSON.stringify(old) !== JSON.stringify(curr)) depParts.push(`~${id}(${old.readyWhen}→${curr.readyWhen})`)
    }
    for (const id of prevMap.keys()) if (!nextMap.has(id)) depParts.push(`-${id}`)
    changes.push(`前置依赖：${depParts.join('、') || '已清空'}`)
  }
  if (JSON.stringify(prev.decisions ?? []) !== JSON.stringify(next.decisions ?? [])) {
    const prevMap = new Map((prev.decisions ?? []).map((d) => [d.id, d]))
    const nextMap = new Map((next.decisions ?? []).map((d) => [d.id, d]))
    for (const [id, curr] of nextMap) {
      const old = prevMap.get(id)
      if (!old) {
        changes.push(`新增决定 ${id}（${curr.topic}）：${curr.conclusion.slice(0, 120)} [${curr.status}]`)
      } else if (JSON.stringify(old) !== JSON.stringify(curr)) {
        changes.push(`更新决定 ${id}（${curr.topic}）：${old.conclusion.slice(0, 120)} [${old.status}] → ${curr.conclusion.slice(0, 120)} [${curr.status}]`)
      }
    }
    for (const [id, old] of prevMap) {
      if (!nextMap.has(id)) changes.push(`移除决定 ${id}（${old.topic}）：${old.conclusion.slice(0, 120)} [${old.status}]`)
    }
  }
  if (JSON.stringify(prev.blockers ?? []) !== JSON.stringify(next.blockers ?? [])) {
    const prevMap = new Map((prev.blockers ?? []).map((b) => [b.id, b]))
    const nextMap = new Map((next.blockers ?? []).map((b) => [b.id, b]))
    for (const [id, curr] of nextMap) {
      const old = prevMap.get(id)
      if (!old || JSON.stringify(old) !== JSON.stringify(curr)) {
        changes.push(`阻塞 ${id} [${curr.scope}/${curr.status}]：${curr.reason.slice(0, 100)}`)
      }
    }
    for (const id of prevMap.keys()) if (!nextMap.has(id)) changes.push(`移除阻塞 ${id}`)
  }
  const detail = changes.length > 0 ? `\n${changes.join('\n')}` : ''
  return `人工保存任务交接（仅记录协调信息，不代表启动执行或最终验收）。${detail}`.slice(0, MAX_COMMENT_TEXT)
}

const statusLabel = (status: Status) => STATUSES.find((s) => s.id === status)?.label ?? status

export interface GranularTaskContext {
  store: BoardStore
  codex?: CodexService
  supervisor?: SupervisorService
}

export async function handleToggleChecklist(
  ctx: GranularTaskContext,
  taskId: string,
  itemId: string,
  body: unknown,
): Promise<BoardData> {
  const parsed = checklistToggleSchema.safeParse(body)
  if (!parsed.success) throw new BoardError(400, 'checklist_input', '验收清单参数无效。')
  const { expectedVersion, operationId } = parsed.data
  return ctx.store.mutate(undefined, (draft) => {
    const task = draft.tasks.find((entry) => entry.id === taskId)
    if (!task) throw new BoardError(404, 'task', '任务不存在。')
    if (task.version !== expectedVersion) throw new BoardError(409, 'task_version', '任务已被其他操作更新，请刷新后重试；当前输入仍保留。')
    const item = task.checklist.find((entry) => entry.id === itemId)
    if (!item) throw new BoardError(404, 'checklist_item', '验收条件不存在。')
    const now = Date.now()
    item.checked = !item.checked
    task.updatedAt = now
    task.activity.push({
      id: randomUUID(),
      kind: 'checklist',
      text: `${item.checked ? '完成验收条件' : '取消勾选'}：${item.text}`,
      createdAt: now,
    })
  }, operationId)
}

export async function handleAddComment(
  ctx: GranularTaskContext,
  taskId: string,
  body: unknown,
): Promise<BoardData> {
  const parsed = commentCreateSchema.safeParse(body)
  if (!parsed.success) throw new BoardError(400, 'comment_input', parsed.error.issues[0]?.message ?? '评论内容无效。')
  const { expectedVersion, operationId, text } = parsed.data
  return ctx.store.mutate(undefined, (draft) => {
    const task = draft.tasks.find((entry) => entry.id === taskId)
    if (!task) throw new BoardError(404, 'task', '任务不存在。')
    if (task.version !== expectedVersion) throw new BoardError(409, 'task_version', '任务已被其他操作更新，请刷新后重试；当前输入仍保留。')
    const now = Date.now()
    task.updatedAt = now
    task.activity.push({
      id: randomUUID(),
      kind: 'comment',
      text,
      createdAt: now,
    })
  }, operationId)
}

export async function handleUpdateCoordination(
  ctx: GranularTaskContext,
  taskId: string,
  body: unknown,
): Promise<BoardData> {
  const parsed = coordinationUpdateSchema.safeParse(body)
  if (!parsed.success) throw new BoardError(400, 'coordination_input', '交接信息无效，请补全决定、依赖条件及阻塞的范围、负责人和解除条件。')
  const { expectedVersion, operationId, coordination } = parsed.data
  return ctx.store.mutate(undefined, (draft) => {
    const task = draft.tasks.find((entry) => entry.id === taskId)
    if (!task) throw new BoardError(404, 'task', '任务不存在。')
    if (task.version !== expectedVersion) throw new BoardError(409, 'task_version', '任务已更新，请保留当前输入并重新载入交接信息。')
    for (const dep of coordination.dependencies ?? []) {
      const source = draft.tasks.find((entry) => entry.id === dep.taskId)
      const retained = task.coordination?.dependencies?.some((entry) => entry.taskId === dep.taskId)
      if (!source && !retained) throw new BoardError(400, 'task_dependency', `前置任务 ${dep.taskId} 不存在或已移入垃圾箱。`)
    }
    if (JSON.stringify(task.coordination ?? {}) === JSON.stringify(coordination)) return false
    const previous = task.coordination
    task.coordination = structuredClone(coordination)
    try { validateCoordinationGraph([...draft.tasks, ...(draft.trashedTasks ?? [])]) }
    catch (error) { throw new BoardError(400, 'task_dependency', error instanceof Error ? error.message : '任务依赖无效。') }
    const now = Date.now()
    task.updatedAt = now
    task.activity.push({
      id: randomUUID(), kind: 'comment', createdAt: now,
      text: summarizeCoordinationDiff(previous, coordination),
    })
  }, operationId)
}

export async function handleTaskTransition(
  ctx: GranularTaskContext,
  taskId: string,
  body: unknown,
): Promise<BoardData> {
  const parsed = transitionSchema.safeParse(body)
  if (!parsed.success) throw new BoardError(400, 'transition_input', '状态流转参数无效。')
  const data = parsed.data
  let enteredReview = false
  const saved = await ctx.store.mutate(undefined, (draft) => {
    const task = draft.tasks.find((entry) => entry.id === taskId)
    if (!task) throw new BoardError(404, 'task', '任务不存在。')
    if (task.version !== data.expectedVersion) throw new BoardError(409, 'task_version', '任务状态已被其他操作更新，请刷新后重试。')
    const now = Date.now()
    if (data.mode === 'move') {
      if (task.status === data.to) return false
      assertOrdinaryTaskMove(task.status, data.to)
      const fromLabel = statusLabel(task.status)
      const toLabel = statusLabel(data.to)
      task.status = data.to
      task.updatedAt = now
      task.activity.push({
        id: randomUUID(),
        kind: 'status',
        text: `任务从「${fromLabel}」移至「${toLabel}」。`,
        createdAt: now,
      })
      if (data.to === 'in_review') enteredReview = true
    } else {
      const action = TASK_DECISIONS[data.decision as TaskDecision]
      if (task.status !== action.from) {
        throw new BoardError(409, 'task_status', `任务状态已变化，请先将任务移至「${statusLabel(action.from)}」再${action.label}。`)
      }
      const note = data.note.trim()
      if (action.needsReason && !note) {
        throw new BoardError(400, 'decision_reason', '请填写退回原因，说明需要修改的内容。')
      }
      const unchecked = task.checklist.filter((item) => !item.checked).length
      if (data.decision === 'acceptance_pass' && unchecked > 0 && !data.allowIncomplete) {
        throw new BoardError(400, 'checklist_incomplete', '验收清单尚未全部完成，请先核对并确认。')
      }
      const targetLabel = statusLabel(action.to)
      const text = `${action.label}，移至「${targetLabel}」。${note ? `\n${note}` : ''}${data.decision === 'acceptance_pass' && unchecked > 0 ? `\n人工确认：仍有 ${unchecked} 项验收条件未完成。` : ''}`
      task.status = action.to
      task.updatedAt = now
      task.activity.push({
        id: randomUUID(),
        kind: action.from === 'in_review' ? 'review' : 'acceptance',
        text,
        createdAt: now,
      })
    }
  }, data.operationId)
  if (enteredReview) ctx.supervisor?.maybeAutoStartReview(taskId)
  return saved
}

export async function handleTrashTask(
  ctx: GranularTaskContext,
  taskId: string,
  body: unknown,
): Promise<BoardData> {
  const parsed = trashTaskSchema.safeParse(body)
  if (!parsed.success) throw new BoardError(400, 'trash_input', '移入垃圾箱参数无效。')
  const { expectedVersion, operationId } = parsed.data
  return ctx.store.mutate(undefined, (draft) => {
    const previous = structuredClone(draft)
    const index = draft.tasks.findIndex((entry) => entry.id === taskId)
    if (index < 0) throw new BoardError(404, 'task', '任务不存在。')
    const task = draft.tasks[index]
    if (task.version !== expectedVersion) throw new BoardError(409, 'task_version', '任务已被其他操作更新，请刷新后重试。')
    const now = Date.now()
    const trashed: TrashedTask = {
      ...task,
      updatedAt: now,
      trashedAt: now,
      activity: [...task.activity, { id: randomUUID(), kind: 'status', text: '任务已移入垃圾箱。', createdAt: now }],
    }
    draft.tasks.splice(index, 1)
    draft.trashedTasks = [trashed, ...(draft.trashedTasks ?? [])]
    ctx.codex?.assertBoardMutation(previous, draft)
    ctx.supervisor?.assertBoardMutation(previous, draft)
  }, operationId)
}

export async function handleRestoreTask(
  ctx: GranularTaskContext,
  taskId: string,
  body: unknown,
): Promise<BoardData> {
  const parsed = restoreTaskSchema.safeParse(body)
  if (!parsed.success) throw new BoardError(400, 'restore_input', '还原任务参数无效。')
  const { operationId } = parsed.data
  return ctx.store.mutate(undefined, (draft) => {
    const trashedList = draft.trashedTasks ?? []
    const index = trashedList.findIndex((entry) => entry.id === taskId)
    if (index < 0) throw new BoardError(404, 'task', '该任务已不在垃圾箱中。')
    const target = trashedList[index]
    let restoredProjectName: string | undefined
    if (!draft.projects.some((project) => project.id === target.projectId)) {
      const trashedProjects = draft.trashedProjects ?? []
      const projectIndex = trashedProjects.findIndex((project) => project.id === target.projectId)
      if (projectIndex < 0) throw new BoardError(404, 'project', '任务所属项目已不存在，无法还原。')
      const baseProject = pickProjectFields(trashedProjects[projectIndex])
      draft.projects = [...draft.projects, baseProject]
      draft.trashedProjects = trashedProjects.filter((project) => project.id !== target.projectId)
      restoredProjectName = baseProject.name
    }
    const now = Date.now()
    const currentInProgress = draft.tasks.filter((t) => t.status === 'in_progress').length
    const fallbackToTodo = target.status === 'in_progress' && currentInProgress >= MAX_IN_PROGRESS_TASKS
    const restoredStatus: Status = fallbackToTodo ? 'todo' : target.status
    const label = statusLabel(restoredStatus)
    const { trashedAt: _trashedAt, ...baseTask } = target
    const projectSuffix = restoredProjectName ? `，所属项目「${restoredProjectName}」已一并还原` : ''
    draft.tasks.unshift({
      ...baseTask,
      status: restoredStatus,
      updatedAt: now,
      activity: [
        ...baseTask.activity,
        {
          id: randomUUID(),
          kind: 'status',
          text: fallbackToTodo
            ? `从垃圾箱还原（进行中并发已满，已恢复至「${label}」${projectSuffix}）。`
            : `从垃圾箱还原，恢复至「${label}」${projectSuffix}。`,
          createdAt: now,
        },
      ],
    })
    draft.trashedTasks = trashedList.filter((entry) => entry.id !== taskId)
  }, operationId)
}

export async function handlePurgeTask(
  ctx: GranularTaskContext,
  taskId: string,
  body: unknown,
): Promise<BoardData> {
  const parsed = purgeTaskSchema.safeParse(body)
  if (!parsed.success) throw new BoardError(400, 'purge_input', '彻底删除任务参数无效。')
  const { operationId } = parsed.data
  return ctx.store.mutate(undefined, (draft) => {
    const previous = structuredClone(draft)
    const trashedList = draft.trashedTasks ?? []
    const index = trashedList.findIndex((entry) => entry.id === taskId)
    if (index < 0) throw new BoardError(404, 'task', '该任务已不在垃圾箱中。')
    draft.trashedTasks = trashedList.filter((entry) => entry.id !== taskId)
    ctx.codex?.assertBoardMutation(previous, draft)
    ctx.supervisor?.assertBoardMutation(previous, draft)
  }, operationId)
}

export async function handleEmptyTrash(
  ctx: GranularTaskContext,
  body: unknown,
): Promise<BoardData> {
  const parsed = emptyTrashSchema.safeParse(body)
  if (!parsed.success) throw new BoardError(400, 'empty_trash_input', '清空垃圾箱参数无效。')
  const { operationId } = parsed.data
  return ctx.store.mutate(undefined, (draft) => {
    if ((draft.trashedTasks?.length ?? 0) === 0 && (draft.trashedProjects?.length ?? 0) === 0) return false
    const previous = structuredClone(draft)
    draft.trashedTasks = []
    draft.trashedProjects = []
    ctx.codex?.assertBoardMutation(previous, draft)
    ctx.supervisor?.assertBoardMutation(previous, draft)
  }, operationId)
}
