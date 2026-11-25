import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { BoardStore } from '../server/store.ts'
import { createBoardServer } from '../server/http.ts'
import { executeAgentTool } from '../server/agents.ts'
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
