import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { BrowserRegistry } from '../server/browsers.ts'
import { BoardStore } from '../server/store.ts'
import { createBoardServer } from '../server/http.ts'
import { confirmBrowserPairing } from '../server/browser-pairing.ts'

async function start(directory: string, uiKey: string, onPairingRequested?: (url: string) => void, confirmBrowserPairing?: (origin: string, code: string, signal: AbortSignal) => Promise<boolean>) {
  const store = await BoardStore.open(directory)
  const browsers = await BrowserRegistry.open(directory)
  const server = createBoardServer(store, undefined, { uiKey, browsers, onPairingRequested, confirmBrowserPairing })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  return { origin, browsers, async close() {
    server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done())); await store.close()
  } }
}

async function connect(origin: string, headers: Record<string, string>) {
  const response = await fetch(`${origin}/api/session`, { headers })
  assert.equal(response.status, 200)
  const value = await response.json() as { csrf: string; browserKey?: string }
  const cookie = response.headers.get('set-cookie')!.split(';')[0]
  return { ...value, cookie, headers: { Cookie: cookie, 'X-Kanban-CSRF': value.csrf, 'Content-Type': 'application/json', Origin: origin } }
}

test('浏览器凭证仅落盘摘要，并发签发与撤销可持久恢复', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-browser-'))
  try {
    const registry = await BrowserRegistry.open(directory)
    const [first, second] = await Promise.all([registry.issue('Chrome/1'), registry.issue('Edg/1')])
    const saved = await readFile(join(directory, 'browsers.json'), 'utf8')
    assert.equal(saved.includes(first.token), false)
    assert.equal(saved.includes(second.token), false)
    assert.equal(JSON.stringify(registry.list()).includes('hash'), false)
    const restored = await BrowserRegistry.open(directory)
    assert.equal(restored.authenticate(first.token), first.id)
    assert.equal(restored.authenticate(second.token), second.id)
    await restored.revoke(first.id)
    const reopened = await BrowserRegistry.open(directory)
    assert.throws(() => reopened.authenticate(first.token), /撤销/)
    assert.equal(reopened.authenticate(second.token), second.id)
    assert.deepEqual(reopened.list().map((entry) => entry.label), ['Edge'])
  } finally { await rm(directory, { recursive: true }) }
})

test('损坏认证文件拒绝打开，保存失败不修改内存且后续仍可签发', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-browser-save-'))
  try {
    const file = join(directory, 'browsers.json')
    await writeFile(file, '{broken')
    await assert.rejects(BrowserRegistry.open(directory), /损坏/)
    assert.equal(await readFile(file, 'utf8'), '{broken')
    await rm(file)
    const registry = await BrowserRegistry.open(directory)
    await mkdir(file)
    await assert.rejects(registry.issue('Chrome/1'))
    assert.deepEqual(registry.list(), [])
    await rm(file, { recursive: true })
    const issued = await registry.issue('Chrome/1')
    assert.equal(registry.authenticate(issued.token), issued.id)
  } finally { await rm(directory, { recursive: true }) }
})

test('首次配对记住浏览器，更换启动配对码后仍可恢复会话和读取台账', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-browser-restart-'))
  let service = await start(directory, 'first-key')
  try {
    const first = await connect(service.origin, { 'X-Kanban-UI-Key': 'first-key' })
    assert.match(first.browserKey!, /^[a-f0-9]{64}$/)
    assert.equal((await fetch(`${service.origin}/api/session`, { headers: { Cookie: first.cookie } })).status, 401)
    assert.equal((await fetch(`${service.origin}/api/board`, { headers: { Cookie: first.cookie } })).status, 403)
    const board = await (await fetch(`${service.origin}/api/board`, { headers: first.headers })).json()
    await service.close()
    service = await start(directory, 'second-key')
    assert.equal((await fetch(`${service.origin}/api/board`, { headers: { ...first.headers, Origin: service.origin } })).status, 401)
    assert.equal((await fetch(`${service.origin}/api/session`, { headers: { 'X-Kanban-UI-Key': 'first-key' } })).status, 401)
    const restored = await connect(service.origin, { 'X-Kanban-Browser-Key': first.browserKey! })
    assert.equal(restored.browserKey, undefined)
    assert.deepEqual(await (await fetch(`${service.origin}/api/board`, { headers: restored.headers })).json(), board)
    const listed = await (await fetch(`${service.origin}/api/browsers`, { headers: restored.headers })).json()
    assert.equal(listed.browsers.length, 1)
    assert.equal(listed.browsers[0].current, true)
    const reused = await fetch(`${service.origin}/api/session`, { headers: { Cookie: restored.cookie, 'X-Kanban-Browser-Key': first.browserKey! } })
    assert.equal(reused.headers.get('set-cookie'), null)
    assert.equal((await reused.json() as { csrf: string }).csrf, restored.csrf)
  } finally { await service.close(); await rm(directory, { recursive: true }) }
})

test('撤销浏览器使其所有会话及恢复凭证失效，其他浏览器不受影响且重启保持撤销', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-browser-revoke-'))
  let service = await start(directory, 'pair-key')
  try {
    const first = await connect(service.origin, { 'X-Kanban-UI-Key': 'pair-key' })
    const secondSession = await connect(service.origin, { 'X-Kanban-Browser-Key': first.browserKey! })
    const other = await connect(service.origin, { 'X-Kanban-UI-Key': 'pair-key' })
    const listed = await (await fetch(`${service.origin}/api/browsers`, { headers: first.headers })).json()
    const currentId = listed.browsers.find((entry: { current: boolean }) => entry.current).id
    const revoke = `${service.origin}/api/browsers/${currentId}`
    assert.equal((await fetch(revoke, { method: 'DELETE', headers: { Cookie: other.cookie } })).status, 403)
    assert.equal((await fetch(revoke, { method: 'DELETE', headers: { ...other.headers, Origin: 'https://untrusted.example' } })).status, 403)
    assert.equal((await fetch(revoke, { method: 'DELETE', headers: other.headers })).status, 200)
    for (const headers of [first.headers, secondSession.headers]) assert.equal((await fetch(`${service.origin}/api/board`, { headers })).status, 401)
    assert.equal((await fetch(`${service.origin}/api/session`, { headers: { 'X-Kanban-Browser-Key': first.browserKey! } })).status, 401)
    assert.equal((await fetch(`${service.origin}/api/board`, { headers: other.headers })).status, 200)
    await service.close()
    service = await start(directory, 'new-key')
    assert.equal((await fetch(`${service.origin}/api/session`, { headers: { 'X-Kanban-Browser-Key': first.browserKey! } })).status, 401)
    const restoredOther = await connect(service.origin, { 'X-Kanban-Browser-Key': other.browserKey! })
    const remaining = await (await fetch(`${service.origin}/api/browsers`, { headers: restoredOther.headers })).json()
    const ownRevoke = await fetch(`${service.origin}/api/browsers/${remaining.browsers[0].id}`, { method: 'DELETE', headers: restoredOther.headers })
    assert.equal(ownRevoke.status, 200)
    assert.match(ownRevoke.headers.get('set-cookie')!, /Max-Age=0/)
    assert.equal((await fetch(`${service.origin}/api/board`, { headers: restoredOther.headers })).status, 401)
  } finally { await service.close(); await rm(directory, { recursive: true }) }
})

test('配对恢复只向启动终端输出地址，拒绝跨来源、Agent 和频繁请求，认证后可获取完整地址', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-pairing-recovery-'))
  const printed: string[] = []
  const service = await start(directory, 'private-pair-key', (url) => printed.push(url))
  try {
    const path = `${service.origin}/api/pairing/request`
    const init = { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json', Origin: service.origin } }
    assert.equal((await fetch(path, { ...init, headers: { 'Content-Type': 'application/json' } })).status, 403)
    assert.equal((await fetch(path, { ...init, headers: { ...init.headers, Origin: 'https://untrusted.example' } })).status, 403)
    assert.equal((await fetch(path, { ...init, headers: { ...init.headers, Authorization: 'Bearer agent' } })).status, 403)
    assert.equal((await fetch(path, { ...init, body: '{"returnKey":true}' })).status, 400)
    const requested = await fetch(path, init)
    assert.equal(requested.status, 200)
    assert.equal((await requested.text()).includes('private-pair-key'), false)
    assert.deepEqual(printed, [`${service.origin}/#pair=private-pair-key`])
    assert.equal((await fetch(path, init)).status, 429)
    assert.equal((await fetch(`${service.origin}/api/pairing`, init)).status, 401)
    const paired = await connect(service.origin, { 'X-Kanban-UI-Key': 'private-pair-key' })
    assert.equal((await fetch(`${service.origin}/api/pairing`, { ...init, headers: { ...init.headers, Cookie: paired.cookie } })).status, 403)
    assert.equal((await fetch(`${service.origin}/api/browsers`, { headers: { Cookie: paired.cookie } })).status, 403)
    const result = await fetch(`${service.origin}/api/pairing`, { ...init, headers: paired.headers })
    assert.equal(result.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await result.json(), { url: `${service.origin}/#pair=private-pair-key` })
  } finally { await service.close(); await rm(directory, { recursive: true }) }
})

test('本机配对只在明确允许后签发浏览器凭证，拒绝跨来源、Agent 和异常参数', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-local-pair-'))
  let decide!: (allowed: boolean) => void
  let shown!: () => void
  const waiting = new Promise<void>((resolve) => { shown = resolve })
  const service = await start(directory, 'never-return-this-key', undefined, async (origin, code) => {
    assert.equal(origin, service.origin); assert.equal(code, '123456'); shown()
    return new Promise<boolean>((resolve) => { decide = resolve })
  })
  try {
    const path = `${service.origin}/api/pairing/confirm`
    const init = { method: 'POST', body: JSON.stringify({ code: '123456' }), headers: { 'Content-Type': 'application/json', Origin: service.origin } }
    assert.equal((await fetch(path, { ...init, headers: { 'Content-Type': 'application/json' } })).status, 403)
    assert.equal((await fetch(path, { ...init, headers: { ...init.headers, Origin: 'https://untrusted.example' } })).status, 403)
    assert.equal((await fetch(path, { ...init, headers: { ...init.headers, Authorization: 'Bearer agent' } })).status, 403)
    for (const body of [{ code: '123456', allowed: true }, { code: '12345' }, { code: "'; exit" }, {}]) {
      assert.equal((await fetch(path, { ...init, body: JSON.stringify(body) })).status, 400)
    }
    const pending = fetch(path, init)
    await waiting
    assert.deepEqual(service.browsers.list(), [])
    assert.equal((await fetch(path, init)).status, 409)
    decide(true)
    const approved = await pending
    assert.equal(approved.status, 200)
    assert.equal(approved.headers.get('cache-control'), 'no-store')
    const value = await approved.json() as { browserKey: string }
    assert.match(value.browserKey, /^[a-f0-9]{64}$/)
    assert.equal(JSON.stringify(value).includes('never-return-this-key'), false)
    assert.equal(Object.keys(value).length, 1)
    const paired = await connect(service.origin, { 'X-Kanban-Browser-Key': value.browserKey })
    assert.equal((await fetch(`${service.origin}/api/board`, { headers: paired.headers })).status, 200)
    const restored = await BrowserRegistry.open(directory)
    assert.equal(restored.authenticate(value.browserKey), service.browsers.list()[0].id)
  } finally { await service.close(); await rm(directory, { recursive: true }) }
})

test('取消或超时不授权，重复本机确认限流；不可用时返回可操作提示', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-local-cancel-'))
  let service = await start(directory, 'pair-key', undefined, async () => false)
  try {
    const request = () => fetch(`${service.origin}/api/pairing/confirm`, { method: 'POST', body: '{"code":"654321"}', headers: { 'Content-Type': 'application/json', Origin: service.origin } })
    const cancelled = await request()
    assert.equal(cancelled.status, 403)
    assert.match((await cancelled.json() as { message: string }).message, /未获授权/)
    assert.deepEqual(service.browsers.list(), [])
    assert.equal((await request()).status, 429)
    await service.close(); service = await start(directory, 'pair-key')
    assert.equal((await request()).status, 503)
    await service.close(); service = await start(directory, 'pair-key', undefined, async () => { throw new Error('desktop unavailable') })
    assert.equal((await request()).status, 500)
    assert.deepEqual(service.browsers.list(), [])
  } finally { await service.close(); await rm(directory, { recursive: true }) }
})

test('浏览器中断本机配对时取消系统确认，不遗留浏览器授权', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-local-abort-'))
  let shown!: () => void
  let cancelled!: () => void
  const waiting = new Promise<void>((resolve) => { shown = resolve })
  const closed = new Promise<void>((resolve) => { cancelled = resolve })
  const service = await start(directory, 'pair-key', undefined, async (_origin, _code, signal) => {
    shown()
    return new Promise<boolean>((resolve) => signal.addEventListener('abort', () => { cancelled(); resolve(false) }, { once: true }))
  })
  try {
    const controller = new AbortController()
    const pending = fetch(`${service.origin}/api/pairing/confirm`, { method: 'POST', body: '{"code":"654321"}', headers: { 'Content-Type': 'application/json', Origin: service.origin }, signal: controller.signal })
    await waiting
    controller.abort()
    await assert.rejects(pending, { name: 'AbortError' })
    await closed
    assert.deepEqual(service.browsers.list(), [])
  } finally { await service.close(); await rm(directory, { recursive: true }) }
})

test('系统确认拒绝不可信来源和验证码，不启动外部确认程序', async () => {
  const signal = new AbortController().signal
  await assert.rejects(confirmBrowserPairing('https://untrusted.example', '123456', signal), /参数无效|仅支持 Windows/)
  await assert.rejects(confirmBrowserPairing('http://127.0.0.1:5173', "'; exit", signal), /参数无效|仅支持 Windows/)
})

test('本机凭证落盘期间断开连接会撤销刚签发的条目', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-local-save-abort-'))
  let disconnected!: () => void
  const aborted = new Promise<void>((resolve) => { disconnected = resolve })
  const service = await start(directory, 'pair-key', undefined, async (_origin, _code, signal) => {
    signal.addEventListener('abort', disconnected, { once: true })
    return true
  })
  let written!: () => void
  let resume!: () => void
  let cleaned!: () => void
  const saved = new Promise<void>((resolve) => { written = resolve })
  const continued = new Promise<void>((resolve) => { resume = resolve })
  const revoked = new Promise<void>((resolve) => { cleaned = resolve })
  const issue = service.browsers.issue.bind(service.browsers)
  const revoke = service.browsers.revoke.bind(service.browsers)
  service.browsers.issue = async (agent) => { const entry = await issue(agent); written(); await continued; return entry }
  service.browsers.revoke = async (id) => { await revoke(id); cleaned() }
  try {
    const controller = new AbortController()
    const pending = fetch(`${service.origin}/api/pairing/confirm`, { method: 'POST', body: '{"code":"654321"}', headers: { 'Content-Type': 'application/json', Origin: service.origin }, signal: controller.signal })
    await saved
    controller.abort()
    await assert.rejects(pending, { name: 'AbortError' })
    // 等服务端确认断开后再放行落盘回执，复现签发期间关闭页面。
    await aborted
    resume()
    await revoked
    assert.deepEqual(service.browsers.list(), [])
    assert.deepEqual((await BrowserRegistry.open(directory)).list(), [])
  } finally { resume(); await service.close(); await rm(directory, { recursive: true }) }
})
