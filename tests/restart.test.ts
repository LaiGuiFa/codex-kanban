import test from 'node:test'
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { BoardError, BoardStore } from '../server/store.ts'
import { BrowserRegistry } from '../server/browsers.ts'
import { createBoardServer } from '../server/http.ts'
import type { CodexService } from '../server/codex.ts'
import { createDemoBoard } from '../src/data.ts'

async function pairWithKey(origin: string, key: string) {
  const response = await fetch(`${origin}/api/pairing`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ key }),
  })
  assert.equal(response.status, 200)
  const value = await response.json() as { csrf: string; browserKey: string }
  return { ...value, headers: { Cookie: response.headers.get('set-cookie')!.split(';')[0], 'X-Kanban-CSRF': value.csrf, 'Content-Type': 'application/json', Origin: origin } }
}

async function connect(origin: string, headers: Record<string, string>) {
  const response = await fetch(`${origin}/api/session`, { headers })
  assert.equal(response.status, 200)
  const value = await response.json() as { csrf: string; browserKey?: string }
  return { ...value, headers: { Cookie: response.headers.get('set-cookie')!.split(';')[0], 'X-Kanban-CSRF': value.csrf, 'Content-Type': 'application/json', Origin: origin } }
}

test('重启接口校验人工会话、来源、CSRF、参数、活动会话并拒绝重复重启和后续写入', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-restart-api-'))
  const store = await BoardStore.open(directory)
  const browsers = await BrowserRegistry.open(directory)
  let calls = 0
  let busy = true
  const codex = { prepareRestart: async () => { if (busy) throw new BoardError(409, 'codex_active', '请先停止会话。') } } as CodexService
  const server = createBoardServer(store, undefined, { uiKey: 'restart-key', browsers, codex, onRestart: () => { calls++ } })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const post = (headers: Record<string, string>, body = '{}', method = 'POST') => fetch(`${origin}/api/restart`, { method, headers, body: method === 'GET' ? undefined : body })
  try {
    assert.equal((await post({})).status, 401)
    const auth = await pairWithKey(origin, 'restart-key')
    assert.equal((await post({ ...auth.headers, Authorization: 'Bearer agent-token' })).status, 403)
    assert.equal((await post({ ...auth.headers, Origin: 'http://evil.invalid' })).status, 403)
    assert.equal((await post({ ...auth.headers, 'X-Kanban-CSRF': '' })).status, 403)
    assert.equal((await post(auth.headers, '{')).status, 400)
    assert.equal((await post(auth.headers, '{"command":"anything"}')).status, 400)
    assert.equal((await post(auth.headers, '{}', 'DELETE')).status, 405)
    assert.equal((await post(auth.headers)).status, 409)
    assert.equal(calls, 0)
    busy = false
    const response = await post(auth.headers)
    assert.equal(response.status, 202)
    const value = await response.json()
    assert.match(value.instanceId, /^[a-f0-9]{32}$/)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(calls, 1)
    assert.equal((await post(auth.headers)).status, 409)
    assert.equal((await (await post(auth.headers, '{}', 'GET')).json()).instanceId, value.instanceId)
    assert.equal((await fetch(`${origin}/api/board`, { method: 'PUT', headers: auth.headers, body: '{}' })).status, 503)
    assert.equal(calls, 1)
  } finally {
    server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done()))
    await store.close(); await rm(directory, { recursive: true })
  }
})

test('重启准备期间请求断开仍完成重启，响应结束和关闭不会重复调度', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-restart-abort-'))
  const store = await BoardStore.open(directory)
  let entered!: () => void
  let release!: () => void
  let restarted!: () => void
  let calls = 0
  const preparing = new Promise<void>((resolve) => { entered = resolve })
  const continued = new Promise<void>((resolve) => { release = resolve })
  const completed = new Promise<void>((resolve) => { restarted = resolve })
  const codex = { prepareRestart: async () => { entered(); await continued } } as CodexService
  const server = createBoardServer(store, undefined, { uiKey: 'restart-key', codex, onRestart: () => { calls++; restarted() } })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  try {
    const auth = await pairWithKey(origin, 'restart-key')
    const controller = new AbortController()
    const disconnected = new Promise<void>((resolve) => { server.once('request', (_request, response) => { response.once('close', resolve) }) })
    const request = fetch(`${origin}/api/restart`, { method: 'POST', headers: auth.headers, body: '{}', signal: controller.signal })
    await preparing
    controller.abort()
    await assert.rejects(request, { name: 'AbortError' })
    await disconnected
    release()
    await completed
    assert.equal(calls, 1)
  } finally {
    release()
    server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done()))
    await store.close(); await rm(directory, { recursive: true })
  }
})

test('未配置进程重启时返回可操作提示', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-restart-disabled-'))
  const store = await BoardStore.open(directory)
  const server = createBoardServer(store, undefined, { uiKey: 'restart-key' })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  try {
    const auth = await pairWithKey(origin, 'restart-key')
    const response = await fetch(`${origin}/api/restart`, { method: 'POST', headers: auth.headers, body: '{}' })
    assert.equal(response.status, 503)
    assert.match((await response.json()).message, /npm run dev/)
  } finally {
    server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done()))
    await store.close(); await rm(directory, { recursive: true })
  }
})

async function waitFor(check: () => boolean | Promise<boolean>, diagnostic: () => string) {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  assert.fail(diagnostic())
}

test('真实服务连续重启更换进程、释放端口和台账锁、保留数据及浏览器认证，关闭后不再启动', { timeout: 45_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-restart-process-'))
  const socket = createServer()
  socket.listen(0, '127.0.0.1'); await once(socket, 'listening')
  const port = (socket.address() as { port: number }).port
  await new Promise<void>((done) => socket.close(() => done()))
  const child = fork(fileURLToPath(new URL('../server/main.ts', import.meta.url)), [], { env: { ...process.env, KANBAN_PORT: String(port), KANBAN_DATA_DIR: directory }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
  let output = ''
  let errors = ''
  let exited = false
  child.stdout!.on('data', (chunk) => { output += chunk })
  child.stderr!.on('data', (chunk) => { errors += chunk })
  child.once('exit', () => { exited = true })
  const startedCount = () => [...output.matchAll(/一次性配对码已写入:/g)].length
  const keyFile = join(directory, 'one_time_key.json')
  const origin = `http://127.0.0.1:${port}`
  try {
    await waitFor(() => startedCount() === 1 || exited, () => output + errors)
    assert.equal(exited, false, output + errors)
    const firstKey = JSON.parse(await readFile(keyFile, 'utf8'))
    assert.equal(firstKey.used, false)
    assert.ok(!Number.isNaN(Date.parse(firstKey.createdAt)))
    let auth: Awaited<ReturnType<typeof connect>> = await pairWithKey(origin, firstKey.key)
    const browserKey = auth.browserKey!
    assert.equal(JSON.parse(await readFile(keyFile, 'utf8')).used, true)
    assert.equal((await fetch(`${origin}/api/pairing`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ key: firstKey.key }) })).status, 401)
    let previousKey = firstKey.key
    const seeded = createDemoBoard()
    const saved = await fetch(`${origin}/api/board`, { method: 'PUT', headers: auth.headers, body: JSON.stringify({ board: seeded, expectedRevision: 0, operationId: randomUUID() }) })
    assert.equal(saved.status, 200)
    const board = await saved.json()
    const originalBytes = await readFile(join(directory, 'board.json'), 'utf8')
    for (let iteration = 1; iteration <= 2; iteration++) {
      const oldPid = JSON.parse(await readFile(join(directory, 'service.lock'), 'utf8')).pid
      const response = await fetch(`${origin}/api/restart`, { method: 'POST', headers: auth.headers, body: '{}' })
      assert.equal(response.status, 202)
      const old = await response.json()
      await waitFor(() => startedCount() === iteration + 1 || exited, () => output + errors)
      assert.equal(exited, false, output + errors)
      assert.notEqual(JSON.parse(await readFile(join(directory, 'service.lock'), 'utf8')).pid, oldPid)
      const nextKey = JSON.parse(await readFile(keyFile, 'utf8'))
      assert.notEqual(nextKey.key, previousKey)
      assert.equal(nextKey.used, false)
      assert.equal(nextKey.usedAt, undefined)
      previousKey = nextKey.key
      assert.equal((await fetch(`${origin}/api/restart`, { headers: auth.headers })).status, 401)
      auth = await connect(origin, { 'X-Kanban-Browser-Key': browserKey })
      assert.equal(JSON.parse(await readFile(keyFile, 'utf8')).used, false)
      assert.notEqual((await (await fetch(`${origin}/api/restart`, { headers: auth.headers })).json()).instanceId, old.instanceId)
      assert.deepEqual(await (await fetch(`${origin}/api/board`, { headers: auth.headers })).json(), board)
      assert.equal(await readFile(join(directory, 'board.json'), 'utf8'), originalBytes)
    }
  } finally {
    if (child.connected) child.send('shutdown')
    await waitFor(() => exited, () => output + errors)
    assert.equal(child.exitCode, 0, errors)
    await assert.rejects(readFile(join(directory, 'service.lock')), { code: 'ENOENT' })
    await rm(directory, { recursive: true })
  }
})
