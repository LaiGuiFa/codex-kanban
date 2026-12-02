import { createHash } from 'node:crypto'
import { mkdir, readdir, stat, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { isPathInside, writeTextAtomic } from '../fs-atomic.ts'
import type { BoardStore } from '../store.ts'
import type { CodexService } from '../codex.ts'
import type { CodexRun } from '../../src/codex-types.ts'
import { taskProject } from '../../src/data.ts'
import type { CodeReviewRun } from '../../src/supervisor-types.ts'
import {
  CONTEXT_DIR_NAME,
  CONTEXT_TASKS_DIR_NAME,
  statusLabel,
} from './schemas.ts'
import { safeGitSummary } from './prompts.ts'
import { coordinationContext } from '../../src/task-coordination.ts'

const SAFE_TASK_ID_RE = /^[A-Za-z0-9._-]+$/
const shortSha256 = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 8)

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

export class SupervisorContextSync {
  private directory: string
  private lastSyncedSummaryHash?: string
  private lastSyncedTaskHashes = new Map<string, string>()

  constructor(directory: string) {
    this.directory = directory
  }

  async sync(params: {
    board: BoardStore
    codex?: CodexService
    reviews: readonly CodeReviewRun[]
    reworkCounts: Record<string, number>
    isClosing: () => boolean
    focusedTaskId?: string
    precomputedGitSummary?: { taskId: string; summary: string }
  }): Promise<{ snapshotVersion: string; focusedTaskFile?: string }> {
    const board = params.board.snapshot()
    const boardRevision = board.revision ?? 0
    const runs = params.codex?.listAll() ?? []
    const latestRunByTask = new Map<string, CodexRun>()
    for (const run of runs) if (!latestRunByTask.has(run.taskId)) latestRunByTask.set(run.taskId, run)
    const latestReviewByTask = new Map<string, CodeReviewRun>()
    for (const review of params.reviews) if (!latestReviewByTask.has(review.taskId)) latestReviewByTask.set(review.taskId, review)

    let focusedGitSummary: string | undefined
    if (params.precomputedGitSummary) {
      focusedGitSummary = params.precomputedGitSummary.summary
    } else if (params.focusedTaskId) {
      const focusedTask = board.tasks.find((entry) => entry.id === params.focusedTaskId)
      const focusedProject = focusedTask ? taskProject(focusedTask, board.projects) : undefined
      if (focusedTask) focusedGitSummary = await safeGitSummary(focusedProject?.path, params.codex?.taskGitBaseline?.(focusedTask.id))
    }

    const gitSummaryTaskId = params.precomputedGitSummary?.taskId ?? params.focusedTaskId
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
      const reworkCount = params.reworkCounts[task.id] ?? 0
      const fileName = safeTaskFileName(task.id, usedFileNames)
      const relativePath = `${CONTEXT_DIR_NAME}/${CONTEXT_TASKS_DIR_NAME}/${fileName}`
      if (params.focusedTaskId && task.id === params.focusedTaskId) focusedTaskFile = relativePath

      taskSummaries.push({
        id: task.id,
        title: task.title,
        projectId: task.projectId,
        status: task.status,
        statusLabel: statusLabel(task.status),
        urgency: task.urgency,
        coordination: task.coordination,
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
        coordinationContext: coordinationContext(task, board),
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
            evidenceRequests: review.report.evidenceRequests,
            limitations: review.report.limitations,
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
    if (params.isClosing()) return { snapshotVersion, focusedTaskFile }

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
        await writeTextAtomic(targetPath, serialized)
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
      await writeTextAtomic(summaryPath, summarySerialized)
      this.lastSyncedSummaryHash = summaryHash
    }

    return { snapshotVersion, focusedTaskFile }
  }
}
