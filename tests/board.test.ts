import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { BoardStore } from '../server/store.ts'
import { createBoardServer } from '../server/http.ts'
import { createDemoBoard } from '../src/data.ts'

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
