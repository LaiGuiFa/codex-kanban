import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { BoardStore, defaultInspectProcessName } from '../server/store.ts'
import { createBoardServer } from '../server/http.ts'
import { createDemoBoard, hasTaskId, validateBoard } from '../src/data.ts'

test('旧台账导入、重启恢复、任务版本和并发冲突', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-test-'))
  let store = await BoardStore.open(directory)
  try {
    const legacy = createDemoBoard()
    const saved = await store.replace(0, legacy, true)
    assert.equal(saved.revision, 1)
    assert.equal(saved.tasks[0].version, 1)
    await assert.rejects(store.replace(1, legacy, true), /不能覆盖导入/)
    const results = await Promise.allSettled([
      store.mutate(1, (board) => { board.tasks[0].title = '新的标题' }),
      store.mutate(1, (board) => { board.tasks[0].title = '不应覆盖' }),
    ])
    assert.deepEqual(results.map((result) => result.status), ['fulfilled', 'rejected'])
    assert.equal(store.snapshot().tasks[0].version, 2)
    assert.equal(store.snapshot().tasks[1].version, 1)
    await store.close()
    store = await BoardStore.open(directory)
    assert.equal(store.snapshot().tasks[0].title, '新的标题')
    assert.equal(store.snapshot().revision, 2)
    assert.deepEqual(JSON.parse(await readFile(join(directory, 'board.json'), 'utf8')), store.snapshot())
  } finally { await store.close(); await rm(directory, { recursive: true }) }
})

test('损坏台账不覆盖，运行中禁止另开同数据服务', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-test-'))
  try {
    await writeFile(join(directory, 'board.json'), '{broken')
    await assert.rejects(BoardStore.open(directory), /避免覆盖/)
    assert.equal(await readFile(join(directory, 'board.json'), 'utf8'), '{broken')
    await rm(join(directory, 'board.json'))
    const store = await BoardStore.open(directory)
    try { await assert.rejects(BoardStore.open(directory), /占用/) } finally { await store.close() }
  } finally { await rm(directory, { recursive: true }) }
})

test('失败写入不更新内存，队列后续仍能保存', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-test-'))
  const store = await BoardStore.open(directory)
  try {
    await mkdir(join(directory, 'board.json'))
    const before = store.snapshot()
    await assert.rejects(store.mutate(0, (board) => { board.nextNumber = 9 }))
    assert.deepEqual(store.snapshot(), before)
    await rm(join(directory, 'board.json'), { recursive: true })
    assert.equal((await store.mutate(0, (board) => { board.nextNumber = 2 })).revision, 1)
  } finally { await store.close(); await rm(directory, { recursive: true }) }
})

test('所有台账写入共用容量护栏，超限拒绝不更新版本或回执，旧超限台账仍允许删减', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-budget-'))
  let store = await BoardStore.open(directory)
  try {
    const board = createDemoBoard()
    const template = { ...board.tasks[0], status: 'todo' as const, description: '中'.repeat(3_000), activity: [], checklist: [] }
    board.tasks = []
    while (Buffer.byteLength(JSON.stringify(board)) < 4_940_000) board.tasks.push({ ...template, id: `seed-${board.tasks.length}` })
    await store.replace(0, board)
    const before = store.snapshot()
    const persisted = await readFile(join(directory, 'board.json'), 'utf8')
    await assert.rejects(store.mutate(undefined, (draft) => {
      for (let i = 0; i < 20; i++) draft.tasks.push({ ...template, id: `extra-${i}` })
    }, randomUUID()), { code: 'board_capacity' })
    assert.deepEqual(store.snapshot(), before)
    assert.equal(await readFile(join(directory, 'board.json'), 'utf8'), persisted)
    await store.close()
    const legacy = structuredClone(before)
    for (let i = 0; i < 30; i++) legacy.tasks.push({ ...template, id: `legacy-${i}` })
    await writeFile(join(directory, 'board.json'), JSON.stringify(legacy))
    store = await BoardStore.open(directory)
    await assert.rejects(store.mutate(undefined, (draft) => { draft.tasks[0].title += '增加体积' }), { code: 'board_capacity' })
    const reduced = await store.mutate(undefined, (draft) => { draft.tasks.pop() })
    assert.ok(Buffer.byteLength(JSON.stringify(reduced)) > 5_000_000)
    assert.equal(reduced.tasks.length, legacy.tasks.length - 1)
  } finally { await store.close(); await rm(directory, { recursive: true }) }
})

test('并发恢复死进程锁只有一个实例成功，孤立候选文件不阻碍启动', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-test-'))
  try {
    assert.throws(() => process.kill(2147483647, 0))
    await writeFile(join(directory, 'service.lock'), JSON.stringify({ pid: 2147483647 }))
    await writeFile(join(directory, 'service-orphan.lock'), '{}')
    const attempts = await Promise.allSettled(Array.from({ length: 8 }, () => BoardStore.open(directory)))
    const successes = attempts.filter((result) => result.status === 'fulfilled')
    assert.equal(successes.length, 1)
    if (successes[0].status === 'fulfilled') await successes[0].value.close()
    const restarted = await BoardStore.open(directory)
    await restarted.close()
    await writeFile(join(directory, 'service.lock'), '')
    await assert.rejects(BoardStore.open(directory), /锁文件损坏/)
    assert.equal(await readFile(join(directory, 'service.lock'), 'utf8'), '')

    // 批次3：真实进程名探测及 PID 复用识别（明确非同名进程才回收，同名或探测未知严格 Fail-closed）
    await rm(join(directory, 'service.lock'))
    const selfName = await defaultInspectProcessName(process.pid)
    assert.ok(selfName && /node/i.test(selfName))
    const dummyPid = process.ppid > 0 && process.ppid !== process.pid ? process.ppid : process.pid
    if (dummyPid !== process.pid) {
      await writeFile(join(directory, 'service.lock'), JSON.stringify({ pid: dummyPid, execName: 'node.exe', createdAt: Date.now() - 60_000 }))
      // 探测未知时保守拒绝，绝不误删锁
      await assert.rejects(BoardStore.open(directory, { inspectProcessName: async () => undefined }), /占用/)
      // 探测仍为 node 时拒绝
      await assert.rejects(BoardStore.open(directory, { inspectProcessName: async () => 'node.exe' }), /占用/)
      // 探测确认为其他软件（如 WeChat.exe）复用 PID 时自动回收旧锁
      const recovered = await BoardStore.open(directory, { inspectProcessName: async () => 'WeChat.exe' })
      await recovered.close()
    }
  } finally { await rm(directory, { recursive: true }) }
})

test('同一操作回执可确认落盘，重复请求不会重复执行', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-test-'))
  const store = await BoardStore.open(directory)
  try {
    const id = randomUUID()
    const next = store.snapshot()
    next.nextNumber = 8
    await store.replace(0, next, false, id)
    const retried = await store.replace(0, next, false, id)
    assert.equal(retried.revision, 1)
    assert.deepEqual(retried.operations, [id])
  } finally { await store.close(); await rm(directory, { recursive: true }) }
})

test('网页 API 的会话、来源、CSRF、导入与版本检查', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-test-'))
  const store = await BoardStore.open(directory)
  const server = createBoardServer(store, undefined, { uiKey: 'test-key' })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address() as { port: number }
  const origin = `http://127.0.0.1:${address.port}`
  try {
    assert.equal((await fetch(`${origin}/api/board`)).status, 401)
    assert.equal((await fetch(`${origin}/api/session`, { headers: { Origin: 'https://untrusted.example' } })).status, 403)
    const session = await fetch(`${origin}/api/pairing`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ key: 'test-key' }) })
    assert.equal(session.status, 200)
    const cookie = session.headers.get('set-cookie')!.split(';')[0]
    const { csrf, browserKey } = await session.json() as { csrf: string; browserKey: string }
    const headers = { Cookie: cookie, 'Content-Type': 'application/json', 'X-Kanban-CSRF': csrf, Origin: origin }
    assert.equal((await fetch(`${origin}/api/session`, { headers: { Cookie: cookie } })).status, 401)
    assert.equal((await fetch(`${origin}/api/pairing`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ key: 'test-key' }) })).status, 401)
    assert.equal((await fetch(`${origin}/api/session`, { headers: { Cookie: cookie, 'X-Kanban-Browser-Key': 'wrong-key' } })).status, 401)
    assert.equal((await fetch(`${origin}/api/session`, { headers: { Cookie: cookie, 'X-Kanban-Browser-Key': browserKey } })).status, 200)
    assert.equal((await fetch(`${origin}/api/board`, { headers: { Cookie: cookie } })).status, 403)
    assert.equal((await fetch(`${origin}/api/board`, { headers: { Cookie: cookie, 'X-Kanban-CSRF': 'wrong-token' } })).status, 403)
    assert.equal((await fetch(`${origin}/api/board`, { headers })).status, 200)
    assert.equal((await fetch(`${origin}/api/board`, { method: 'PUT', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: '{}' })).status, 403)
    assert.equal((await fetch(`${origin}/api/board`, { headers: { ...headers, Authorization: 'Bearer agent' } })).status, 403)
    const board = createDemoBoard()
    const imported = await fetch(`${origin}/api/import`, { method: 'POST', headers, body: JSON.stringify({ operationId: randomUUID(), expectedRevision: 0, board }) })
    assert.equal(imported.status, 200)
    assert.equal((await imported.json() as { revision: number }).revision, 1)
    assert.equal((await fetch(`${origin}/api/board`, { method: 'PUT', headers, body: JSON.stringify({ operationId: randomUUID(), expectedRevision: 0, board }) })).status, 409)
    assert.equal((await fetch(`${origin}/api/board`, { method: 'PUT', headers, body: JSON.stringify({ operationId: randomUUID(), expectedRevision: 1, board: { invalid: true } }) })).status, 400)
    assert.equal(store.snapshot().revision, 1)
    await rm(join(directory, 'board.json'))
    await mkdir(join(directory, 'board.json'))
    const failed = await fetch(`${origin}/api/board`, { method: 'PUT', headers, body: JSON.stringify({ operationId: randomUUID(), expectedRevision: 1, board }) })
    assert.equal(failed.status, 500)
    assert.equal((await failed.json() as { error: string }).error, 'server_error')
    assert.equal(store.snapshot().revision, 1)
  } finally {
    server.closeAllConnections()
    await new Promise<void>((done) => server.close(() => done()))
    await store.close()
    await rm(directory, { recursive: true })
  }
})

test('垃圾箱支持移入、持久化恢复、项目锁定保护、ID 防碰撞与并发名额释放', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-trash-'))
  let store = await BoardStore.open(directory)
  try {
    const demo = createDemoBoard()
    const imported = await store.replace(0, demo, true)
    const inProgress = imported.tasks.find((task) => task.status === 'in_progress')!
    assert.ok(inProgress.projectSnapshot)

    // 1. 移入垃圾箱并落盘持久化
    const trashedAt = Date.now()
    const afterTrash = await store.replace(imported.revision!, {
      ...imported,
      tasks: imported.tasks.filter((task) => task.id !== inProgress.id),
      trashedTasks: [{ ...inProgress, trashedAt }],
    }, false, randomUUID())
    assert.equal(afterTrash.trashedTasks?.length, 1)
    assert.equal(afterTrash.tasks.some((task) => task.id === inProgress.id), false)
    assert.equal(hasTaskId(afterTrash, inProgress.id), true)

    // 2. 重启后垃圾箱数据完整保留
    await store.close()
    store = await BoardStore.open(directory)
    const reopened = store.snapshot()
    assert.equal(reopened.trashedTasks?.length, 1)
    assert.equal(reopened.trashedTasks![0].id, inProgress.id)

    // 3. 校验：垃圾箱任务与活跃任务 ID 重复或无效 trashedAt 会被拒绝
    assert.throws(() => validateBoard({
      ...reopened,
      tasks: [inProgress, ...reopened.tasks],
    }), /invalid task/)
    assert.throws(() => validateBoard({
      ...reopened,
      trashedTasks: [{ ...reopened.trashedTasks![0], trashedAt: Number.NaN }],
    }), /invalid trashed task/)

    // 4. 已锁定项目的任务即使先入垃圾箱再还原，也不能篡改所属项目
    const otherProject = reopened.projects.find((project) => project.id !== inProgress.projectId)!
    await assert.rejects(
      store.replace(reopened.revision!, {
        ...reopened,
        tasks: [{ ...inProgress, projectId: otherProject.id, projectSnapshot: otherProject }, ...reopened.tasks],
        trashedTasks: [],
      }, false, randomUUID()),
      /不能修改其所属项目/,
    )

    // 5. 移入垃圾箱后释放并发名额；当进行中已满 3 项时，无法直接以 in_progress 还原，降级至 todo 可正常还原
    const todos = reopened.tasks.filter((task) => task.status === 'todo').slice(0, 2)
    const filled = await store.replace(reopened.revision!, {
      ...reopened,
      tasks: reopened.tasks.map((task) => todos.some((entry) => entry.id === task.id) ? { ...task, status: 'in_progress' } : task),
    }, false, randomUUID())
    assert.equal(filled.tasks.filter((task) => task.status === 'in_progress').length, 3)

    const { trashedAt: _removedAt, ...restoredRaw } = filled.trashedTasks![0]
    await assert.rejects(
      store.replace(filled.revision!, {
        ...filled,
        tasks: [restoredRaw, ...filled.tasks],
        trashedTasks: [],
      }, false, randomUUID()),
      /进行中队列最多只能同时执行/,
    )

    const restoredAsTodo = await store.replace(filled.revision!, {
      ...filled,
      tasks: [{ ...restoredRaw, status: 'todo' }, ...filled.tasks],
      trashedTasks: [],
    }, false, randomUUID())
    assert.equal(restoredAsTodo.trashedTasks?.length, 0)
    assert.equal(restoredAsTodo.tasks.find((task) => task.id === inProgress.id)?.status, 'todo')
    assert.equal(restoredAsTodo.tasks.find((task) => task.id === inProgress.id)?.projectSnapshot?.id, inProgress.projectId)
  } finally {
    await store.close()
    await rm(directory, { recursive: true })
  }
})
