import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { BoardError, type BoardStore } from './store.ts'
import { MODELS, taskProject, type BoardData, type Task, type TaskActivity } from '../src/data.ts'
import type { AttachmentStore } from './attachments.ts'

export interface AgentIdentity { id: string; label: string; projectIds: string[] }
interface Credential extends AgentIdentity { hash: string; createdAt: number }
const digest = (token: string) => createHash('sha256').update(token).digest('hex')

export class AgentRegistry {
  private entries: Credential[] = []
  private file: string
  private queue: Promise<unknown> = Promise.resolve()
  private constructor(directory: string) { this.file = join(directory, 'agents.json') }
  static async open(directory: string) {
    const registry = new AgentRegistry(directory)
    try {
      registry.entries = z.array(z.object({ id: z.uuid(), label: z.string().min(1).max(60), projectIds: z.array(z.string().min(1)).min(1), hash: z.string().regex(/^[a-f0-9]{64}$/), createdAt: z.number() }).strict()).parse(JSON.parse(await readFile(registry.file, 'utf8')))
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Agent 凭证文件损坏，已停止启动。', { cause: error }) }
    return registry
  }
  list() { return this.entries.map(({ hash: _hash, ...entry }) => structuredClone(entry)) }
  authenticate(token: string): AgentIdentity {
    const entry = this.entries.find((item) => item.hash === digest(token))
    if (!entry) throw new BoardError(401, 'agent_auth', 'Agent 凭证无效或已撤销。')
    return { id: entry.id, label: entry.label, projectIds: [...entry.projectIds] }
  }
  private save(change: (entries: Credential[]) => void) {
    const result = this.queue.then(async () => {
      const next = structuredClone(this.entries)
      change(next)
      const temporary = `${this.file}.${randomUUID()}.tmp`
      await writeFile(temporary, JSON.stringify(next, null, 2), { flag: 'wx', mode: 0o600 })
      await rename(temporary, this.file)
      this.entries = next
    })
    this.queue = result.catch(() => undefined)
    return result
  }
  async issue(label: string, projectIds: string[]) {
    const token = randomBytes(32).toString('hex')
    const entry = { id: randomUUID(), label, projectIds: [...new Set(projectIds)], hash: digest(token), createdAt: Date.now() }
    await this.save((entries) => { if (entries.length >= 100) throw new BoardError(400, 'agent_limit', '最多保留 100 个凭证，请先撤销不用的凭证。'); entries.push(entry) })
    return { ...this.list().find((item) => item.id === entry.id)!, token }
  }
  async revoke(id: string) { await this.save((entries) => { const index = entries.findIndex((entry) => entry.id === id); if (index >= 0) entries.splice(index, 1) }) }
}

const text = (maximum: number) => z.string().trim().min(1).max(maximum)
const taskId = text(100)
const expectedVersion = z.number().int().positive()
const operationId = z.uuid().describe('每次新操作生成 UUID；重试同一操作必须使用原 UUID。')
export const AGENT_SCHEMAS = {
  taskboard_list: z.object({ projectId: text(100).optional(), status: z.enum(['saved', 'todo', 'in_progress', 'in_review', 'in_acceptance', 'done']).optional(), offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(100).default(50) }).strict(),
  taskboard_get: z.object({ taskId }).strict(),
  taskboard_create: z.object({ projectId: text(100), title: text(100), description: z.string().max(10_000).default(''), status: z.enum(['saved', 'todo']).default('todo'), urgency: z.enum(['relaxed', 'normal', 'urgent']).default('normal'), modelId: z.enum(MODELS.map((model) => model.id) as [string, ...string[]]).default('default'), operationId }).strict(),
  taskboard_update_title: z.object({ taskId, expectedVersion, title: text(100), operationId }).strict(),
  taskboard_move: z.object({ taskId, expectedVersion, status: z.enum(['saved', 'todo', 'in_progress', 'in_review']), operationId }).strict(),
  taskboard_comment_add: z.object({ taskId, expectedVersion, text: text(4_000), operationId }).strict(),
  taskboard_comments: z.object({ taskId, offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(100).default(50) }).strict(),
  taskboard_attachments: z.object({ taskId }).strict(),
  taskboard_attachment_get: z.object({ taskId, attachmentId: z.uuid(), offset: z.number().int().min(0).default(0), maxBytes: z.number().int().min(1).max(256 * 1024).default(64 * 1024) }).strict(),
  taskboard_execution_report: z.object({ taskId, expectedVersion, operationId, summary: text(4_000), changedFiles: z.array(text(1_000)).max(100), verification: z.array(z.object({ command: text(1_000), result: z.enum(['passed', 'failed', 'not_run']), details: z.string().max(4_000) }).strict()).max(30), remainingIssues: z.array(text(2_000)).max(50) }).strict(),
}
export type AgentToolName = keyof typeof AGENT_SCHEMAS
const transitions: Record<string, string[]> = { saved: ['todo'], todo: ['saved', 'in_progress'], in_progress: ['todo', 'in_review'] }

function scopedTask(board: BoardData, id: string, actor: AgentIdentity): Task {
  const task = board.tasks.find((entry) => entry.id === id && actor.projectIds.includes(entry.projectId))
  if (!task) throw new BoardError(404, 'task_not_found', '任务不存在或不在授权项目内。')
  return task
}

export async function executeAgentTool(store: BoardStore, actor: AgentIdentity, name: AgentToolName, input: unknown, attachments?: AttachmentStore) {
  const args = AGENT_SCHEMAS[name].parse(input)
  const board = store.snapshot()
  if (name === 'taskboard_attachments' || name === 'taskboard_attachment_get') {
    const value = args as z.infer<typeof AGENT_SCHEMAS.taskboard_attachment_get>
    const task = scopedTask(board, value.taskId, actor)
    if (name === 'taskboard_attachments') return { taskId: task.id, version: task.version, attachments: task.attachments ?? [] }
    if (!attachments || !task.attachments?.some((file) => file.id === value.attachmentId)) throw new BoardError(404, 'attachment', '任务附件不存在。')
    return attachments.read(value.attachmentId, value.offset, value.maxBytes)
  }
  if (name === 'taskboard_list') {
    const value = args as z.infer<typeof AGENT_SCHEMAS.taskboard_list>
    if (value.projectId && !actor.projectIds.includes(value.projectId)) throw new BoardError(403, 'project_scope', '项目不在授权范围内。')
    const tasks = board.tasks.filter((task) => actor.projectIds.includes(task.projectId) && (!value.projectId || task.projectId === value.projectId) && (!value.status || task.status === value.status))
    return { projects: board.projects.filter((project) => actor.projectIds.includes(project.id)), total: tasks.length, tasks: tasks.slice(value.offset, value.offset + value.limit).map((task) => {
      const { id, title, status, urgency, projectId, version, updatedAt, checklist } = task
      return { id, title, status, urgency, projectId, version, updatedAt, project: taskProject(task, board.projects), checklist: { total: checklist.length, checked: checklist.filter((item) => item.checked).length } }
    }) }
  }
  if (name === 'taskboard_get' || name === 'taskboard_comments') {
    const value = args as z.infer<typeof AGENT_SCHEMAS.taskboard_comments>
    const task = scopedTask(board, value.taskId, actor)
    if (name === 'taskboard_get') return { task, project: taskProject(task, board.projects) }
    const events = task.activity.filter((event) => event.kind === 'comment' || event.kind === 'report')
    return { taskId: task.id, version: task.version, total: events.length, events: events.slice(value.offset, value.offset + value.limit) }
  }
  const mutation = args as { taskId?: string; expectedVersion?: number; operationId: string }
  let resultId = mutation.taskId
  const saved = await store.mutate(undefined, (draft) => {
    const now = Date.now()
    const event = (kind: TaskActivity['kind'], body: string, extra: Partial<TaskActivity> = {}): TaskActivity => ({ id: mutation.operationId, kind, text: body, createdAt: now, source: { kind: 'agent', id: actor.id, label: actor.label }, ...extra })
    if (name === 'taskboard_create') {
      const value = args as z.infer<typeof AGENT_SCHEMAS.taskboard_create>
      if (!actor.projectIds.includes(value.projectId) || !draft.projects.some((project) => project.id === value.projectId)) throw new BoardError(403, 'project_scope', '项目不在授权范围内。')
      let number = draft.nextNumber
      while (draft.tasks.some((task) => task.id === `KB-${String(number).padStart(3, '0')}`)) number++
      const id = `KB-${String(number).padStart(3, '0')}`
      draft.tasks.unshift({ id, title: value.title, description: value.description, projectId: value.projectId, modelId: value.modelId, urgency: value.urgency, status: value.status, createdAt: now, updatedAt: now, checklist: [], activity: [event('created', 'Agent 创建任务。')] })
      draft.nextNumber = number + 1
      resultId = id
      return
    }
    const task = scopedTask(draft, mutation.taskId!, actor)
    if (task.version !== mutation.expectedVersion) throw new BoardError(409, 'task_version', '任务版本已变化，请重新读取后操作。')
    if (name === 'taskboard_update_title') {
      if (task.status === 'done') throw new BoardError(403, 'human_only', '已完成任务的标题由人工维护。')
      task.title = (args as z.infer<typeof AGENT_SCHEMAS.taskboard_update_title>).title
      task.activity.push(event('updated', 'Agent 更新任务标题。'))
    } else if (name === 'taskboard_move') {
      const { status } = args as z.infer<typeof AGENT_SCHEMAS.taskboard_move>
      if (!transitions[task.status]?.includes(status)) throw new BoardError(403, 'transition', 'Agent 最多推进到待审查；审查、验收与已完成状态由人工处理。')
      task.activity.push(event('status', `Agent 将任务从 ${task.status} 移至 ${status}。`))
      task.status = status
    } else if (name === 'taskboard_comment_add') task.activity.push(event('comment', (args as z.infer<typeof AGENT_SCHEMAS.taskboard_comment_add>).text))
    else {
      const { summary, changedFiles, verification, remainingIssues } = args as z.infer<typeof AGENT_SCHEMAS.taskboard_execution_report>
      const report = { summary, changedFiles, verification, remainingIssues }
      const body = [summary, `改动文件：\n${changedFiles.join('\n') || '无'}`, `验证：\n${verification.map((item) => `[${item.result}] ${item.command}\n${item.details}`).join('\n') || '未提供'}`, `剩余问题：\n${remainingIssues.join('\n') || '无'}`].join('\n\n')
      task.activity.push(event('report', body, { report }))
    }
    task.updatedAt = now
  }, mutation.operationId)
  // 创建重试时回调不会再次执行，用固定活动 ID 找回原任务。
  const task = resultId ? saved.tasks.find((task) => task.id === resultId) : saved.tasks.find((task) => task.activity.some((event) => event.id === mutation.operationId && event.source?.id === actor.id))
  return { applied: true, task: task && actor.projectIds.includes(task.projectId) ? task : null }
}
