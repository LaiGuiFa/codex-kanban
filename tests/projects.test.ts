import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { BoardError, BoardStore } from '../server/store.ts'
import { createBoardServer } from '../server/http.ts'
import { executeAgentTool } from '../server/agents.ts'
import { handleTrashProject } from '../server/project-routes.ts'
import type { CodexService } from '../server/codex.ts'
import type { SupervisorService } from '../server/supervisor.ts'
import { createDemoBoard, isTaskProjectLocked, taskProject, validateBoard, type Project, type TaskActivity } from '../src/data.ts'

test('编辑项目仅影响新建、已保存、待办任务，其余四种状态保留原信息', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-projects-'))
  const store = await BoardStore.open(directory)
  try {
    const original = createDemoBoard()
    await store.replace(0, original)
    const before = store.snapshot()
    const oldProject = { ...before.projects[0] }
    const changed = await store.mutate(before.revision, (board) => {
      Object.assign(board.projects[0], { name: '新名称', path: join(directory, 'new') })
    })
    for (const task of changed.tasks.filter((entry) => entry.projectId === oldProject.id)) {
      assert.equal(taskProject(task, changed.projects)?.name, ['saved', 'todo'].includes(task.status) ? '新名称' : oldProject.name)
      assert.equal(isTaskProjectLocked(task), !['saved', 'todo'].includes(task.status))
      assert.equal(task.version, before.tasks.find((entry) => entry.id === task.id)!.version)
    }
    const pending = changed.tasks.find((task) => task.projectId === oldProject.id && task.status === 'todo')!
    const started = await store.mutate(changed.revision, (board) => {
      board.tasks.find((task) => task.id === pending.id)!.status = 'in_progress'
      board.tasks.push({ ...board.tasks[0], id: 'new-task', status: 'todo' })
    })
    assert.deepEqual(started.tasks.find((task) => task.id === pending.id)!.projectSnapshot, changed.projects[0])
    assert.equal(taskProject(started.tasks.at(-1)!, started.projects)!.path, changed.projects[0].path)
    const otherProject = started.projects[1]
    const reassigned = await store.mutate(started.revision, (board) => { board.tasks.find((task) => task.id === 'new-task')!.projectId = otherProject.id })
    assert.equal(taskProject(reassigned.tasks.at(-1)!, reassigned.projects)!.id, otherProject.id)
  } finally { await store.close(); await rm(directory, { recursive: true }) }
})

test('服务端锁定项目归属和快照，退回或省略快照不能解锁，普通内容仍可编辑', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-projects-'))
  const store = await BoardStore.open(directory)
  try {
    await store.replace(0, createDemoBoard())
    const original = store.snapshot()
    const task = original.tasks.find((entry) => entry.status === 'in_progress')!
    for (const field of ['id', 'name', 'path', 'color'] as const) {
      await assert.rejects(store.mutate(original.revision, (board) => {
        const target = board.tasks.find((entry) => entry.id === task.id)!
        target.projectSnapshot![field] = field === 'color' ? '#123456' : 'changed'
      }), /不能修改/)
    }
    await assert.rejects(store.mutate(original.revision, (board) => {
      const target = board.tasks.find((entry) => entry.id === task.id)!
      target.status = 'todo'; target.projectId = original.projects[1].id; delete target.projectSnapshot
    }), /不能修改/)
    assert.equal(store.snapshot().revision, original.revision)
    const legacyClient = store.snapshot()
    const returned = legacyClient.tasks.find((entry) => entry.id === task.id)!
    delete returned.projectSnapshot
    returned.status = 'todo'; returned.title = '允许修改任务标题'
    legacyClient.projects[0].path = join(directory, 'new')
    const saved = await store.replace(original.revision!, legacyClient)
    const locked = saved.tasks.find((entry) => entry.id === task.id)!
    assert.equal(locked.title, '允许修改任务标题')
    assert.deepEqual(locked.projectSnapshot, task.projectSnapshot)
    assert.equal(isTaskProjectLocked(locked), true)
    await store.close()
    const reopened = await BoardStore.open(directory)
    try { assert.deepEqual(reopened.snapshot().tasks.find((entry) => entry.id === task.id)!.projectSnapshot, task.projectSnapshot) }
    finally { await reopened.close() }
  } finally { await store.close(); await rm(directory, { recursive: true }) }
})

test('旧台账读取补齐已开始任务快照，快照字段和项目引用严格校验', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-projects-'))
  const legacy = createDemoBoard()
  await writeFile(join(directory, 'board.json'), JSON.stringify(legacy))
  const store = await BoardStore.open(directory)
  try {
    const loaded = store.snapshot()
    for (const task of loaded.tasks) assert.equal(!!task.projectSnapshot, !['saved', 'todo'].includes(task.status))
    await store.mutate(loaded.revision, (board) => { board.projects[0].name = '升级后项目' })
    const persisted = JSON.parse(await readFile(join(directory, 'board.json'), 'utf8'))
    assert.deepEqual(persisted, store.snapshot())
    for (const change of [{ id: 'missing' }, { path: 123 }, { name: '' }, { color: 'red' }]) {
      const invalid = store.snapshot()
      Object.assign(invalid.tasks.find((task) => task.projectSnapshot)!.projectSnapshot!, change)
      assert.throws(() => validateBoard(invalid), /invalid task project/)
    }
    assert.doesNotThrow(() => validateBoard(legacy))
  } finally { await store.close(); await rm(directory, { recursive: true }) }
})

test('升级前已开始后退回的任务按明确活动历史锁定，Agent list/get 与详情项目一致', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-projects-'))
  const legacy = createDemoBoard()
  const histories: [TaskActivity['kind'], string][] = [
    ['status', '任务从「进行中」移至「待办」。'],
    ['status', '任务从「待办」移至「进行中」。'],
    ['status', 'Agent 将任务从 in_progress 移至 todo。'],
    ['status', 'Agent 将任务从 todo 移至 in_progress。'],
    ['created', '创建任务，进入「待审查」。'],
    ['comment', '人工请求启动 Codex，会话输出和权限核对见执行面板；执行结束不等于人工验收。'],
    ['review', '审查退回，移至「进行中」。'],
    ['acceptance', '验收退回，移至「进行中」。'],
  ]
  legacy.tasks = histories.map(([kind, text], index) => ({ ...legacy.tasks[0], id: `legacy-${index}`, status: 'todo', activity: [{ id: randomUUID(), kind, text, createdAt: Date.now() }] }))
  legacy.tasks.push({ ...legacy.tasks[0], id: 'never-started', activity: [{ id: randomUUID(), kind: 'comment', text: '以后进入进行中', createdAt: Date.now() }] })
  await writeFile(join(directory, 'board.json'), JSON.stringify(legacy))
  const store = await BoardStore.open(directory)
  try {
    await store.mutate(undefined, (board) => { board.projects[0].name = '新项目名'; board.projects[0].path = join(directory, 'new') })
    const actor = { id: randomUUID(), label: 'project-test', projectIds: ['kanban'] }
    const listed = await executeAgentTool(store, actor, 'taskboard_list', {}) as { projects: Project[]; tasks: { id: string; project: Project }[] }
    assert.equal(listed.projects[0].name, '新项目名')
    for (const task of listed.tasks) {
      const expected = task.id === 'never-started' ? '新项目名' : legacy.projects[0].name
      assert.equal(task.project.name, expected)
      const detail = await executeAgentTool(store, actor, 'taskboard_get', { taskId: task.id }) as { project: Project }
      assert.deepEqual(detail.project, task.project)
    }
    const pending = store.snapshot().tasks.find((task) => task.id === 'never-started')!
    await executeAgentTool(store, actor, 'taskboard_move', { taskId: pending.id, expectedVersion: pending.version, status: 'in_progress', operationId: randomUUID() })
    assert.equal(store.snapshot().tasks.find((task) => task.id === pending.id)!.projectSnapshot!.name, '新项目名')
  } finally { await store.close(); await rm(directory, { recursive: true }) }
})

test('HTTP 项目编辑保留已开始任务，Git 概览及补丁按任务快照选择目录，禁止绕过锁定', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-projects-'))
  const store = await BoardStore.open(join(directory, 'data'))
  const server = createBoardServer(store, undefined, { uiKey: 'projects-test' })
  try {
    const paths = [join(directory, 'old'), join(directory, 'new')]
    for (const [index, path] of paths.entries()) {
      await mkdir(path)
      await promisify(execFile)('git', ['-c', 'core.hooksPath=/dev/null', 'init', '-q'], { cwd: path, windowsHide: true })
      await writeFile(join(path, 'location.txt'), index === 0 ? 'old-location\n' : 'new-location\n')
    }
    const board = createDemoBoard()
    board.projects[0].path = paths[0]
    await store.replace(0, board)
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    const session = await fetch(`${origin}/api/pairing`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ key: 'projects-test' }) })
    const headers = { Cookie: session.headers.get('set-cookie')!.split(';')[0], 'X-Kanban-CSRF': (await session.json() as { csrf: string }).csrf, 'Content-Type': 'application/json' }
    const put = (value: ReturnType<BoardStore['snapshot']>) => fetch(`${origin}/api/board`, { method: 'PUT', headers, body: JSON.stringify({ operationId: randomUUID(), expectedRevision: value.revision, board: value }) })
    const next = store.snapshot()
    next.projects[0].name = '新项目名'; next.projects[0].path = paths[1]
    assert.equal((await put(next)).status, 200)
    const tasks = store.snapshot().tasks.filter((task) => task.projectId === board.projects[0].id)
    for (const task of tasks) {
      const endpoint = `${origin}/api/projects/${task.projectId}/git?taskId=${task.id}`
      const expected = ['saved', 'todo'].includes(task.status) ? paths[1] : paths[0]
      const overview = await fetch(endpoint, { headers })
      assert.equal(overview.status, 200)
      assert.equal((await overview.json() as { root: string }).root, expected)
      const patch = await fetch(`${endpoint}&path=location.txt&mode=untracked`, { headers })
      assert.equal(patch.status, 200)
      assert.match((await patch.json() as { text: string }).text, expected === paths[0] ? /old-location/ : /new-location/)
    }
    const global = await fetch(`${origin}/api/projects/kanban/git`, { headers })
    assert.equal((await global.json() as { root: string }).root, paths[1])
    assert.equal((await fetch(`${origin}/api/projects/kanban/git?taskId=missing`, { headers })).status, 404)
    assert.equal((await fetch(`${origin}/api/projects/design/git?taskId=${tasks[0].id}`, { headers })).status, 404)
    const invalid = store.snapshot()
    invalid.tasks.find((task) => task.status === 'done')!.projectId = 'design'
    delete invalid.tasks.find((task) => task.status === 'done')!.projectSnapshot
    assert.equal((await put(invalid)).status, 409)
  } finally {
    server.closeAllConnections()
    if (server.listening) await new Promise<void>((done) => server.close(() => done()))
    await store.close(); await rm(directory, { recursive: true })
  }
})

test('项目移入垃圾箱：拦截进行中任务、级联移入任务、按项目还原/单任务联动还原与永久删除', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-projects-trash-'))
  const store = await BoardStore.open(join(directory, 'data'))
  const server = createBoardServer(store, undefined, { uiKey: 'projects-trash-test' })
  try {
    await store.replace(0, createDemoBoard())
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    const session = await fetch(`${origin}/api/pairing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ key: 'projects-trash-test' }),
    })
    const headers = {
      Cookie: session.headers.get('set-cookie')!.split(';')[0],
      'X-Kanban-CSRF': (await session.json() as { csrf: string }).csrf,
      'Content-Type': 'application/json',
      Origin: origin,
    }

    // 1. kanban 项目有进行中任务，禁止通过专用接口或整板 PUT 移入垃圾箱
    const beforeBlocked = store.snapshot()
    const blockedRes = await fetch(`${origin}/api/projects/kanban/trash`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ operationId: randomUUID() }),
    })
    assert.equal(blockedRes.status, 409)
    assert.equal((await blockedRes.json() as { error: string }).error, 'project_has_in_progress_tasks')
    assert.deepEqual(store.snapshot(), beforeBlocked)

    // 整板 PUT 绕过同样被拦截
    const bypass = store.snapshot()
    const kanbanProj = bypass.projects.find((p) => p.id === 'kanban')!
    bypass.projects = bypass.projects.filter((p) => p.id !== 'kanban')
    bypass.trashedProjects = [{ ...kanbanProj, trashedAt: Date.now() }]
    bypass.trashedTasks = bypass.tasks.filter((t) => t.projectId === 'kanban').map((t) => ({ ...t, trashedAt: Date.now() }))
    bypass.tasks = bypass.tasks.filter((t) => t.projectId !== 'kanban')
    const bypassRes = await fetch(`${origin}/api/board`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ operationId: randomUUID(), expectedRevision: bypass.revision, board: bypass }),
    })
    assert.equal(bypassRes.status, 409)
    assert.equal((await bypassRes.json() as { error: string }).error, 'project_has_in_progress_tasks')

    // 2. docs 项目无进行中任务（含 todo 与 in_acceptance），允许移入垃圾箱且全部任务级联移入
    const docsTaskIds = store.snapshot().tasks.filter((t) => t.projectId === 'docs').map((t) => t.id)
    assert.ok(docsTaskIds.length >= 2)
    const trashOp = randomUUID()
    const trashRes = await fetch(`${origin}/api/projects/docs/trash`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ operationId: trashOp }),
    })
    assert.equal(trashRes.status, 200)
    const afterTrash = store.snapshot()
    assert.equal(afterTrash.projects.some((p) => p.id === 'docs'), false)
    assert.equal(afterTrash.trashedProjects?.some((p) => p.id === 'docs'), true)
    assert.equal(afterTrash.tasks.some((t) => t.projectId === 'docs'), false)
    for (const id of docsTaskIds) {
      assert.equal(afterTrash.trashedTasks?.some((t) => t.id === id), true)
    }

    // 同一 operationId 幂等重试不重复写入
    const retryRes = await fetch(`${origin}/api/projects/docs/trash`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ operationId: trashOp }),
    })
    assert.equal(retryRes.status, 200)
    assert.equal(store.snapshot().trashedProjects?.filter((p) => p.id === 'docs').length, 1)

    // validateBoard 禁止活跃任务引用垃圾箱项目，禁止项目同时存在于活跃与垃圾箱
    const invalidActiveTask = store.snapshot()
    const { trashedAt: _t, ...rehydratedTask } = invalidActiveTask.trashedTasks!.find((t) => t.projectId === 'docs')!
    invalidActiveTask.tasks.push(rehydratedTask)
    assert.throws(() => validateBoard(invalidActiveTask), /invalid task/)

    const invalidDupProject = store.snapshot()
    invalidDupProject.projects.push({ ...invalidDupProject.trashedProjects![0] })
    assert.throws(() => validateBoard(invalidDupProject), /invalid trashed project/)

    // 3. 还原垃圾箱项目中的单个任务时，自动将所属项目一并还原，其余任务保留在垃圾箱
    const singleTaskId = docsTaskIds[0]
    const restoreSingleRes = await fetch(`${origin}/api/tasks/${encodeURIComponent(singleTaskId)}/restore`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ operationId: randomUUID() }),
    })
    assert.equal(restoreSingleRes.status, 200)
    const afterSingleRestore = store.snapshot()
    assert.equal(afterSingleRestore.projects.some((p) => p.id === 'docs'), true)
    assert.equal(afterSingleRestore.trashedProjects?.some((p) => p.id === 'docs') ?? false, false)
    assert.equal(afterSingleRestore.tasks.some((t) => t.id === singleTaskId), true)
    assert.equal(afterSingleRestore.trashedTasks?.some((t) => t.id === docsTaskIds[1]), true)

    // 4. 再次将 docs 移入垃圾箱（此时仅剩 singleTaskId 为活跃，docsTaskIds[1] 原先已在垃圾箱），测试按 taskIds 撤销与整项目还原
    assert.equal((await fetch(`${origin}/api/projects/docs/trash`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ operationId: randomUUID() }),
    })).status, 200)
    assert.equal((await fetch(`${origin}/api/projects/docs/restore`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ operationId: randomUUID(), taskIds: [singleTaskId] }),
    })).status, 200)
    const afterSelectiveRestore = store.snapshot()
    assert.equal(afterSelectiveRestore.projects.some((p) => p.id === 'docs'), true)
    assert.equal(afterSelectiveRestore.tasks.some((t) => t.id === singleTaskId), true)
    assert.equal(afterSelectiveRestore.trashedTasks?.some((t) => t.id === docsTaskIds[1]), true)

    // 5. 再次移入垃圾箱后执行整项目还原（restoreTasks 默认 true）
    assert.equal((await fetch(`${origin}/api/projects/docs/trash`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ operationId: randomUUID() }),
    })).status, 200)
    assert.equal((await fetch(`${origin}/api/projects/docs/restore`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ operationId: randomUUID() }),
    })).status, 200)
    const afterFullRestore = store.snapshot()
    assert.equal(afterFullRestore.projects.some((p) => p.id === 'docs'), true)
    for (const id of docsTaskIds) {
      assert.equal(afterFullRestore.tasks.some((t) => t.id === id), true)
    }

    // 6. 移入垃圾箱后永久删除项目，连带清理该项目所有垃圾箱任务，并在重启后保持一致
    assert.equal((await fetch(`${origin}/api/projects/docs/trash`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ operationId: randomUUID() }),
    })).status, 200)
    const purgeRes = await fetch(`${origin}/api/projects/docs/purge`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ operationId: randomUUID() }),
    })
    assert.equal(purgeRes.status, 200)
    const afterPurge = store.snapshot()
    assert.equal(afterPurge.projects.some((p) => p.id === 'docs'), false)
    assert.equal(afterPurge.trashedProjects?.some((p) => p.id === 'docs') ?? false, false)
    assert.equal(afterPurge.trashedTasks?.some((t) => t.projectId === 'docs') ?? false, false)

    await store.close()
    const reopened = await BoardStore.open(join(directory, 'data'))
    try {
      assert.deepEqual(reopened.snapshot(), afterPurge)
    } finally {
      await reopened.close()
    }
  } finally {
    server.closeAllConnections()
    if (server.listening) await new Promise<void>((done) => server.close(() => done()))
    await store.close(); await rm(directory, { recursive: true })
  }
})

test('项目内存在正在排队/执行的 Codex 会话或代码审查时禁止移入垃圾箱', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-projects-active-'))
  const store = await BoardStore.open(directory)
  try {
    await store.replace(0, createDemoBoard())
    const before = store.snapshot()
    const fakeCodex = {
      assertBoardMutation() {
        throw new BoardError(409, 'codex_active_task', '任务有正在排队、执行的 Codex 会话。')
      },
    } as unknown as CodexService
    await assert.rejects(
      handleTrashProject({ store, codex: fakeCodex }, 'docs', { operationId: randomUUID() }),
      (error: unknown) => error instanceof BoardError && error.status === 409 && error.code === 'codex_active_task',
    )
    assert.deepEqual(store.snapshot(), before)

    const fakeSupervisor = {
      assertBoardMutation() {
        throw new BoardError(409, 'review_active_task', '任务正在执行代码审查。')
      },
    } as unknown as SupervisorService
    await assert.rejects(
      handleTrashProject({ store, supervisor: fakeSupervisor }, 'docs', { operationId: randomUUID() }),
      (error: unknown) => error instanceof BoardError && error.status === 409 && error.code === 'review_active_task',
    )
    assert.deepEqual(store.snapshot(), before)
  } finally {
    await store.close()
    await rm(directory, { recursive: true })
  }
})

test('安全边界：项目垃圾箱接口强制人机隔离与 CSRF、垃圾箱项目对 Agent 不可见、防快照/替换残留与原型键污染', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-projects-sec-'))
  const store = await BoardStore.open(join(directory, 'data'))
  const server = createBoardServer(store, undefined, { uiKey: 'projects-sec-key' })
  try {
    await store.replace(0, createDemoBoard())
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    const session = await fetch(`${origin}/api/pairing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ key: 'projects-sec-key' }),
    })
    const cookie = session.headers.get('set-cookie')!.split(';')[0]
    const { csrf } = await session.json() as { csrf: string }
    const headers = { Cookie: cookie, 'X-Kanban-CSRF': csrf, 'Content-Type': 'application/json', Origin: origin }

    // 1. 缺少 CSRF、携带 Agent Bearer 或错误方法均被拒绝
    for (const action of ['trash', 'restore', 'purge'] as const) {
      const noCsrf = await fetch(`${origin}/api/projects/docs/${action}`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json', Origin: origin },
        body: JSON.stringify({ operationId: randomUUID() }),
      })
      assert.equal(noCsrf.status, 403, `no csrf ${action}`)
      const agentAttempt = await fetch(`${origin}/api/projects/docs/${action}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${'a'.repeat(64)}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ operationId: randomUUID() }),
      })
      assert.equal(agentAttempt.status, 403, `agent ${action}`)
      const wrongMethod = await fetch(`${origin}/api/projects/docs/${action}`, { method: 'GET', headers })
      assert.equal(wrongMethod.status, 405, `method ${action}`)
    }

    // 2. 将 docs 移入垃圾箱后，拥有 docs 授权的 MCP Agent 不得读取或在其下创建任务，且 Git 接口返回 404
    assert.equal((await fetch(`${origin}/api/projects/docs/trash`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ operationId: randomUUID() }),
    })).status, 200)

    const actor = { id: randomUUID(), label: 'docs-agent', projectIds: ['docs'] }
    const listed = await executeAgentTool(store, actor, 'taskboard_list', {}) as { projects: Project[]; tasks: unknown[] }
    assert.equal(listed.projects.length, 0)
    assert.equal(listed.tasks.length, 0)
    await assert.rejects(
      executeAgentTool(store, actor, 'taskboard_create', { projectId: 'docs', title: '越权创建', operationId: randomUUID() }),
      (error: unknown) => error instanceof BoardError && error.status === 403 && error.code === 'project_scope',
    )
    assert.equal((await fetch(`${origin}/api/projects/docs/git`, { headers })).status, 404)
    assert.equal((await fetch(`${origin}/api/projects/docs/git/branches`, { headers })).status, 404)

    // 3. 垃圾箱中已锁定的任务 projectSnapshot 不得污染 trashedAt 字段
    const trashedDocsTasks = store.snapshot().trashedTasks!.filter((t) => t.projectId === 'docs')
    for (const task of trashedDocsTasks) {
      if (task.projectSnapshot) {
        assert.equal('trashedAt' in task.projectSnapshot, false)
      }
    }

    // 4. store.replace 省略 trashedProjects/trashedTasks 时不会残留旧垃圾箱项目
    const current = store.snapshot()
    const cleanNext = {
      version: 1 as const,
      projects: current.projects,
      tasks: current.tasks,
      nextNumber: current.nextNumber,
    }
    const replaced = await store.replace(current.revision!, cleanNext)
    assert.equal(replaced.trashedProjects, undefined)
    assert.equal(replaced.trashedTasks, undefined)

    // 5. validateBoard 拒绝原型污染项目 ID 并剥离额外字段
    for (const badId of ['__proto__', 'constructor', 'prototype', 'bad\nid', 'x'.repeat(101)]) {
      const bad = store.snapshot()
      bad.projects.push({ id: badId, name: '坏项目', path: '', color: '#35967c' })
      assert.throws(() => validateBoard(bad), /invalid project/, badId)
    }
    const polluted = store.snapshot()
    const extraProject = Object.assign({ id: 'clean-p', name: '洁净项目', path: '', color: '#35967c' }, { injected: true })
    polluted.projects.push(extraProject)
    const validated = validateBoard(polluted)
    const savedProj = validated.projects.find((p) => p.id === 'clean-p')!
    assert.deepEqual(Object.keys(savedProj).sort(), ['color', 'id', 'name', 'path'])
  } finally {
    server.closeAllConnections()
    if (server.listening) await new Promise<void>((done) => server.close(() => done()))
    await store.close(); await rm(directory, { recursive: true })
  }
})
