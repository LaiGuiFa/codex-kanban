import { execFile } from 'node:child_process'
import { link, mkdir, readFile, readlink, rmdir, unlink, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createDemoBoard, isTaskProjectLocked, MAX_IN_PROGRESS_TASKS, pickProjectFields, taskProject, validateBoard, type BoardData } from '../src/data.ts'
import { writeJsonAtomic } from './fs-atomic.ts'
import { assertTaskBranch } from './git.ts'
import { validateCoordinationGraph } from '../src/task-coordination.ts'

export const HUMAN_BOARD_REQUEST_LIMIT = 5_000_000
const HUMAN_SAVE_ENVELOPE_RESERVE = 64

function execStem(name: string): string {
  return basename(name.trim()).toLowerCase().replace(/\.exe$/i, '')
}

export function defaultInspectProcessName(pid: number): Promise<string | undefined> {
  return new Promise((done) => {
    if (process.platform === 'win32') {
      execFile('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { windowsHide: true, shell: false, timeout: 2000 }, (error, stdout) => {
        if (error) { done(undefined); return }
        for (const line of String(stdout).split(/\r?\n/)) {
          const match = /^"([^"]+)","(\d+)"/.exec(line.trim())
          if (match && Number(match[2]) === pid) {
            done(match[1])
            return
          }
        }
        done(undefined)
      })
      return
    }
    if (process.platform === 'linux') {
      readlink(`/proc/${pid}/exe`)
        .then((target) => {
          const cleaned = target.replace(/\s*\(deleted\)$/, '').trim()
          done(cleaned ? basename(cleaned) : undefined)
        })
        .catch(() => done(undefined))
      return
    }
    if (process.platform === 'darwin') {
      execFile('ps', ['-p', String(pid), '-o', 'comm='], { shell: false, timeout: 2000 }, (error, stdout) => {
        if (error) { done(undefined); return }
        const raw = String(stdout).trim()
        done(raw.startsWith('/') ? basename(raw) : undefined)
      })
      return
    }
    done(undefined)
  })
}

export class BoardError extends Error {
  status: number
  code: string
  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

export class BoardStore {
  private data: BoardData
  private directory: string
  private queue: Promise<unknown> = Promise.resolve()
  private lock: string
  private closed = false
  private listeners = new Set<(previous: BoardData, next: BoardData) => void>()

  private constructor(directory: string, data: BoardData, lock: string) {
    this.directory = directory
    this.data = data
    this.lock = lock
  }

  onMutated(listener: (previous: BoardData, next: BoardData) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  static async open(directory: string, options: { inspectProcessName?: (pid: number) => Promise<string | undefined> } = {}): Promise<BoardStore> {
    await mkdir(directory, { recursive: true })
    const lock = join(directory, 'service.lock')
    const inspectProcessName = options.inspectProcessName ?? defaultInspectProcessName
    // 先完整写入候选锁，再原子建立硬链接，崩溃不会留下空锁阻止重启。
    const candidate = join(directory, `service-${randomUUID()}.lock`)
    await writeFile(candidate, JSON.stringify({ pid: process.pid, execName: basename(process.execPath), createdAt: Date.now() }), { flag: 'wx' })
    let acquired = false
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        try { await link(candidate, lock); acquired = true; break }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
        // 恢复者必须互斥，并在取得恢复锁后重新检查 PID，不能删除另一实例的新锁。
        const recovery = join(directory, 'recovery.lock')
        try { await mkdir(recovery) }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('台账锁正在恢复；若异常退出遗留 recovery.lock，请确认无服务运行后移除该空目录。')
          throw error
        }
        try {
          let held: { pid: number; execName?: unknown }
          try { held = JSON.parse(await readFile(lock, 'utf8')) }
          catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw new Error('锁文件损坏，请确认无其他服务后备份并移除 service.lock。') }
          if (!Number.isSafeInteger(held.pid) || held.pid < 1) throw new Error('锁文件无效，请人工检查。')
          let alive = false
          try {
            process.kill(held.pid, 0)
            alive = true
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code
            if (code === 'EPERM') alive = true
            else if (code !== 'ESRCH') throw error
          }
          if (alive) {
            // 仅当锁记录了进程名且明确核实当前存活 PID 属于非同名进程（如 PID 被其他软件复用）时才允许回收；无法核实一律保守拒绝。
            let recycledToOtherApp = false
            if (held.pid !== process.pid && typeof held.execName === 'string' && held.execName.trim()) {
              const actualName = await inspectProcessName(held.pid).catch(() => undefined)
              if (actualName && execStem(actualName) !== execStem(held.execName)) {
                recycledToOtherApp = true
              }
            }
            if (!recycledToOtherApp) throw new Error('本地台账已被其他服务占用。')
          }
          await unlink(lock)
          try { await link(candidate, lock); acquired = true; break }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
        } finally { await rmdir(recovery) }
      }
      if (!acquired) throw new Error('无法取得本地台账锁，请稍后重试。')
    } finally { await unlink(candidate) }
    try {
      const file = join(directory, 'board.json')
      let data: BoardData
      try {
        data = validateBoard(JSON.parse(await readFile(file, 'utf8')))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('本地台账无法读取，已停止服务以避免覆盖原数据。', { cause: error })
        data = { ...createDemoBoard(), tasks: [], nextNumber: 1, revision: 0 }
      }
      // 旧台账尚无快照，已开始的任务以升级时的项目信息锁定。
      for (const task of [...data.tasks, ...(data.trashedTasks ?? [])]) {
        if (isTaskProjectLocked(task) && !task.projectSnapshot) task.projectSnapshot = pickProjectFields(taskProject(task, data.projects, data.trashedProjects)!)
      }
      return new BoardStore(directory, { ...data, revision: data.revision ?? 0 }, lock)
    } catch (error) {
      await unlink(lock)
      throw error
    }
  }

  snapshot(): BoardData { return structuredClone(this.data) }

  // 外部证据清理须与台账修改串行，持锁期间只读快照，不提交或增加台账版本。
  withSnapshot<T>(action: (snapshot: BoardData) => Promise<T>): Promise<T> {
    const result = this.queue.then(() => {
      if (this.closed) throw new BoardError(503, 'closed', '台账服务已关闭。')
      return action(this.snapshot())
    })
    this.queue = result.catch(() => undefined)
    return result
  }

  // 版本检查与修改放在同一个串行队列，先落盘成功，再替换内存快照。
  mutate(expectedRevision: number | undefined, update: (draft: BoardData) => void | false, operationId?: string, options: { allowInProgressOverflow?: boolean; allowLaunchRollback?: boolean } = {}): Promise<BoardData> {
    const result = this.queue.then(async () => {
      if (this.closed) throw new BoardError(503, 'closed', '台账服务已关闭。')
      if (operationId && this.data.operations?.includes(operationId)) return this.snapshot()
      if (expectedRevision !== undefined && expectedRevision !== this.data.revision) throw new BoardError(409, 'conflict', '看板已被其他操作更新，请刷新后重试；当前输入仍保留。')
      const previousBoard = this.snapshot()
      const draft = this.snapshot()
      if (update(draft) === false) return previousBoard
      if (!options.allowInProgressOverflow) {
        const previousInProgress = new Set(previousBoard.tasks.filter((task) => task.status === 'in_progress').map((task) => task.id))
        const nextInProgress = draft.tasks.filter((task) => task.status === 'in_progress')
        if (nextInProgress.some((task) => !previousInProgress.has(task.id)) && nextInProgress.length > MAX_IN_PROGRESS_TASKS) {
          throw new BoardError(409, 'in_progress_limit', `进行中队列最多只能同时执行 ${MAX_IN_PROGRESS_TASKS} 个任务；请先完成当前任务，或在待办任务中启动执行加入排队。`)
        }
      }
      const previousById = new Map([...this.data.tasks, ...(this.data.trashedTasks ?? [])].map((entry) => [entry.id, entry]))
      const draftAllProjects = [...draft.projects, ...(draft.trashedProjects ?? [])]
      for (const task of [...draft.tasks, ...(draft.trashedTasks ?? [])]) {
        const previous = previousById.get(task.id)
        // 旧客户端保存任务时省略新字段，不应清除已有确认、交接和已启动标记。
        if (previous?.coordination && task.coordination === undefined) task.coordination = structuredClone(previous.coordination)
        if (previous?.startedAt !== undefined && task.startedAt === undefined && !options.allowLaunchRollback) task.startedAt = previous.startedAt
        for (const dep of task.coordination?.dependencies ?? []) {
          if (!draft.tasks.some((entry) => entry.id === dep.taskId) && !previous?.coordination?.dependencies?.some((entry) => entry.taskId === dep.taskId)) {
            throw new BoardError(400, 'task_dependency', `前置任务 ${dep.taskId} 不存在或已移入垃圾箱。`)
          }
        }
        if (previous?.coordination?.handoff?.ready && task.coordination?.handoff?.ready &&
          (previous.title !== task.title || previous.description !== task.description || previous.targetBranch !== task.targetBranch ||
            JSON.stringify(previous.attachments ?? []) !== JSON.stringify(task.attachments ?? []) ||
            previous.coordination.group !== task.coordination.group ||
            JSON.stringify(previous.coordination.dependencies ?? []) !== JSON.stringify(task.coordination.dependencies ?? []) ||
            JSON.stringify(previous.coordination.decisions ?? []) !== JSON.stringify(task.coordination.decisions ?? []) ||
            JSON.stringify(previous.checklist.map((item) => item.text)) !== JSON.stringify(task.checklist.map((item) => item.text)) ||
            previous.status === 'done' && task.status !== 'done' ||
            ['in_review', 'in_acceptance'].includes(previous.status) && task.status === 'todo')) {
          task.coordination.handoff.ready = false
          task.activity.push({ id: randomUUID(), kind: 'comment', text: '需求、依赖或决定变更，或任务重新打开、审查退回，原交接已失效；请核对后重新确认交接就绪。', createdAt: Date.now() })
        }
        if (previous?.targetBranch !== undefined && previous.targetBranch !== task.targetBranch && isTaskProjectLocked(previous)) {
          throw new BoardError(409, 'task_branch_locked', '已开始任务的目标分支已锁定，不能修改或清除。请人工切换到绑定分支；需使用其他分支时请另建任务。')
        }
        if (previous && isTaskProjectLocked(previous) && !(options.allowLaunchRollback && !isTaskProjectLocked(task))) {
          const project = taskProject(previous, this.data.projects, this.data.trashedProjects)!
          if (task.projectId !== previous.projectId || task.projectSnapshot &&
            (['id', 'name', 'path', 'color'] as const).some((key) => task.projectSnapshot![key] !== project[key])) {
            throw new BoardError(409, 'task_project_locked', '任务已进入进行中或后续状态，不能修改其所属项目或项目信息。')
          }
          // 即使退回已保存/待办、移入垃圾箱或旧客户端省略快照，也不能解除锁定。
          task.projectSnapshot = pickProjectFields(project)
        } else if (isTaskProjectLocked(task)) {
          const project = draftAllProjects.find((entry) => entry.id === task.projectId)
          if (previous && task.projectSnapshot && project &&
            (['id', 'name', 'path', 'color'] as const).some((key) => task.projectSnapshot![key] !== project[key])) {
            throw new BoardError(409, 'task_project_locked', '任务项目快照与当前项目不一致，请刷新后重试。')
          }
          if (!task.projectSnapshot && project) task.projectSnapshot = pickProjectFields(project)
        }
        const path = taskProject(task, draft.projects, draft.trashedProjects)?.path ?? ''
        if (task.targetBranch !== undefined && (!previous || previous.targetBranch !== task.targetBranch || task.projectId !== previous.projectId || path !== taskProject(previous, this.data.projects, this.data.trashedProjects)?.path)) {
          await assertTaskBranch(path, task.targetBranch, false)
        }
      }
      try { validateCoordinationGraph([...draft.tasks, ...(draft.trashedTasks ?? [])]) }
      catch (error) { throw new BoardError(400, 'task_dependency', error instanceof Error ? error.message : '任务依赖无效。') }
      const next = validateBoard(draft)
      next.revision = this.data.revision! + 1
      next.operations = [...(this.data.operations ?? []), ...(operationId ? [operationId] : [])].slice(-100)
      for (const task of [...next.tasks, ...(next.trashedTasks ?? [])]) {
        const previous = previousById.get(task.id)
        const same = previous && JSON.stringify({ ...previous, version: 0 }) === JSON.stringify({ ...task, version: 0 })
        task.version = previous ? (previous.version ?? 1) + (same ? 0 : 1) : 1
      }
      {
        const humanSaveBytes = Buffer.byteLength(JSON.stringify({
          board: next,
          expectedRevision: next.revision,
          operationId: '00000000-0000-0000-0000-000000000000',
        }))
        if (humanSaveBytes >= HUMAN_BOARD_REQUEST_LIMIT - HUMAN_SAVE_ENVELOPE_RESERVE && Buffer.byteLength(JSON.stringify(next)) >= Buffer.byteLength(JSON.stringify(this.data))) {
          throw new BoardError(413, 'board_capacity', '台账容量已接近人工保存上限，已拒绝本次写入；请先清理或归档旧任务后再试。')
        }
      }
      await writeJsonAtomic(join(this.directory, 'board.json'), next)
      this.data = next
      const nextSnapshot = this.snapshot()
      for (const listener of this.listeners) {
        try { listener(structuredClone(previousBoard), structuredClone(nextSnapshot)) }
        catch (error) { console.error('台账变更监听器执行失败：', error) }
      }
      return nextSnapshot
    })
    this.queue = result.catch(() => undefined)
    return result
  }

  replace(expectedRevision: number, value: unknown, importing = false, operationId?: string, beforeReplace?: (current: BoardData, next: BoardData) => void): Promise<BoardData> {
    let next: BoardData
    try { next = validateBoard(value) }
    catch { throw new BoardError(400, 'invalid_board', '台账格式无效，修改未保存。') }
    return this.mutate(expectedRevision, (draft) => {
      if (importing && (draft.revision !== 0 || draft.tasks.length > 0)) throw new BoardError(409, 'already_initialized', '服务端已有数据，不能覆盖导入；原浏览器数据仍保留。')
      beforeReplace?.(draft, next)
      if (next.trashedTasks === undefined) delete draft.trashedTasks
      if (next.trashedProjects === undefined) delete draft.trashedProjects
      Object.assign(draft, next)
    }, operationId, { allowInProgressOverflow: importing })
  }

  async close() {
    if (this.closed) return
    this.closed = true
    await this.queue
    await unlink(this.lock)
  }
}
