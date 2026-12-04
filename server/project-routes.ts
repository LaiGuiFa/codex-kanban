import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { BoardError } from './store.ts'
import type { GranularTaskContext } from './task-routes.ts'
import {
  MAX_IN_PROGRESS_TASKS,
  pickProjectFields,
  STATUSES,
  type BoardData,
  type Status,
  type Task,
  type TrashedProject,
  type TrashedTask,
} from '../src/data.ts'

const projectTrashSchema = z.object({
  operationId: z.uuid(),
}).strict()

const projectRestoreSchema = z.object({
  operationId: z.uuid(),
  restoreTasks: z.boolean().default(true),
  taskIds: z.array(z.string().min(1).max(100)).max(1000).optional(),
}).strict()

const projectPurgeSchema = z.object({
  operationId: z.uuid(),
}).strict()

const statusLabel = (status: Status) => STATUSES.find((s) => s.id === status)?.label ?? status

export function assertProjectCanBeTrashed(current: BoardData, next: BoardData): void {
  const nextProjectIds = new Set(next.projects.map((project) => project.id))
  for (const project of current.projects) {
    if (nextProjectIds.has(project.id)) continue
    const inProgress = current.tasks.filter((task) => task.projectId === project.id && task.status === 'in_progress')
    if (inProgress.length > 0) {
      throw new BoardError(
        409,
        'project_has_in_progress_tasks',
        `项目「${project.name}」有 ${inProgress.length} 个进行中的任务（${inProgress.map((t) => t.id).join('、')}），请先完成或移出「进行中」后再移入垃圾箱。`,
      )
    }
  }
}

export async function handleTrashProject(
  ctx: GranularTaskContext,
  projectId: string,
  body: unknown,
): Promise<BoardData> {
  const parsed = projectTrashSchema.safeParse(body)
  if (!parsed.success) throw new BoardError(400, 'project_trash_input', '移入垃圾箱参数无效。')
  const { operationId } = parsed.data
  return ctx.store.mutate(undefined, (draft) => {
    const previous = structuredClone(draft)
    const index = draft.projects.findIndex((entry) => entry.id === projectId)
    if (index < 0) {
      const alreadyTrashed = (draft.trashedProjects ?? []).some((entry) => entry.id === projectId)
      throw new BoardError(404, 'project', alreadyTrashed ? '该项目已在垃圾箱中。' : '项目不存在。')
    }
    const project = draft.projects[index]
    const projectTasks = draft.tasks.filter((task) => task.projectId === projectId)
    const inProgress = projectTasks.filter((task) => task.status === 'in_progress')
    if (inProgress.length > 0) {
      throw new BoardError(
        409,
        'project_has_in_progress_tasks',
        `项目「${project.name}」有 ${inProgress.length} 个进行中的任务（${inProgress.map((t) => t.id).join('、')}），请先完成或移出「进行中」后再移入垃圾箱。`,
      )
    }
    const now = Date.now()
    const trashedProject: TrashedProject = { ...pickProjectFields(project), trashedAt: now }
    draft.projects.splice(index, 1)
    draft.trashedProjects = [trashedProject, ...(draft.trashedProjects ?? [])]

    const trashedBatch: TrashedTask[] = projectTasks.map((task) => ({
      ...task,
      updatedAt: now,
      trashedAt: now,
      activity: [
        ...task.activity,
        {
          id: randomUUID(),
          kind: 'status',
          text: `所属项目「${project.name}」已移入垃圾箱，任务随项目一并移入垃圾箱。`,
          createdAt: now,
        },
      ],
    }))
    draft.tasks = draft.tasks.filter((task) => task.projectId !== projectId)
    draft.trashedTasks = [...trashedBatch, ...(draft.trashedTasks ?? [])]

    ctx.codex?.assertBoardMutation(previous, draft)
    ctx.supervisor?.assertBoardMutation(previous, draft)
  }, operationId)
}

export async function handleRestoreProject(
  ctx: GranularTaskContext,
  projectId: string,
  body: unknown,
): Promise<BoardData> {
  const parsed = projectRestoreSchema.safeParse(body)
  if (!parsed.success) throw new BoardError(400, 'project_restore_input', '还原项目参数无效。')
  const { operationId, restoreTasks, taskIds } = parsed.data
  return ctx.store.mutate(undefined, (draft) => {
    const trashedProjects = draft.trashedProjects ?? []
    const index = trashedProjects.findIndex((entry) => entry.id === projectId)
    if (index < 0) throw new BoardError(404, 'project', '该项目已不在垃圾箱中。')
    const baseProject = pickProjectFields(trashedProjects[index])
    draft.projects = [...draft.projects, baseProject]
    draft.trashedProjects = trashedProjects.filter((entry) => entry.id !== projectId)

    const trashedList = draft.trashedTasks ?? []
    const taskIdSet = taskIds ? new Set(taskIds) : undefined
    const toRestore = taskIdSet
      ? trashedList.filter((entry) => entry.projectId === projectId && taskIdSet.has(entry.id))
      : restoreTasks
        ? trashedList.filter((entry) => entry.projectId === projectId)
        : []

    if (toRestore.length > 0) {
      const now = Date.now()
      let currentInProgress = draft.tasks.filter((t) => t.status === 'in_progress').length
      const restoredIds = new Set(toRestore.map((entry) => entry.id))
      const restoredTasks: Task[] = toRestore.map((target) => {
        const fallbackToTodo = target.status === 'in_progress' && currentInProgress >= MAX_IN_PROGRESS_TASKS
        const restoredStatus: Status = fallbackToTodo ? 'todo' : target.status
        if (restoredStatus === 'in_progress') currentInProgress += 1
        const label = statusLabel(restoredStatus)
        const { trashedAt: _taskTrashedAt, ...baseTask } = target
        return {
          ...baseTask,
          status: restoredStatus,
          updatedAt: now,
          activity: [
            ...baseTask.activity,
            {
              id: randomUUID(),
              kind: 'status',
              text: fallbackToTodo
                ? `随项目「${baseProject.name}」从垃圾箱还原（进行中并发已满，已恢复至「${label}」）。`
                : `随项目「${baseProject.name}」从垃圾箱还原，恢复至「${label}」。`,
              createdAt: now,
            },
          ],
        }
      })
      draft.tasks = [...restoredTasks, ...draft.tasks]
      draft.trashedTasks = trashedList.filter((entry) => !restoredIds.has(entry.id))
    }
  }, operationId)
}

export async function handlePurgeProject(
  ctx: GranularTaskContext,
  projectId: string,
  body: unknown,
): Promise<BoardData> {
  const parsed = projectPurgeSchema.safeParse(body)
  if (!parsed.success) throw new BoardError(400, 'project_purge_input', '永久删除项目参数无效。')
  const { operationId } = parsed.data
  return ctx.store.mutate(undefined, (draft) => {
    const previous = structuredClone(draft)
    const trashedProjects = draft.trashedProjects ?? []
    if (!trashedProjects.some((entry) => entry.id === projectId)) {
      throw new BoardError(404, 'project', '该项目已不在垃圾箱中。')
    }
    draft.trashedProjects = trashedProjects.filter((entry) => entry.id !== projectId)
    draft.trashedTasks = (draft.trashedTasks ?? []).filter((entry) => entry.projectId !== projectId)
    ctx.codex?.assertBoardMutation(previous, draft)
    ctx.supervisor?.assertBoardMutation(previous, draft)
  }, operationId)
}
