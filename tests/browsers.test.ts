import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { BrowserRegistry } from '../server/browsers.ts'
import { BoardError, BoardStore } from '../server/store.ts'
import { createBoardServer } from '../server/http.ts'
import { OneTimeKeyStore } from '../server/one-time-key.ts'
import type { CodexService } from '../server/codex.ts'

async function start(directory: string, key?: string, keyFile?: string, extraOptions: { codex?: CodexService; onRestart?: () => void } = {}) {
  const store = await BoardStore.open(directory)
  const browsers = await BrowserRegistry.open(directory)
  const oneTimeKey = await OneTimeKeyStore.create(keyFile, key)
  const server = createBoardServer(store, undefined, { oneTimeKey, browsers, ...extraOptions })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  return { origin, browsers, oneTimeKey, async close() {
    server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done())); await store.close()
  } }
}

async function pair(origin: string, key: string) {
  const response = await fetch(`${origin}/api/pairing`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ key }),
  })
  assert.equal(response.status, 200)
  const value = await response.json() as { csrf: string; browserKey: string }
  const cookie = response.headers.get('set-cookie')!.split(';')[0]
  return { ...value, cookie, headers: { Cookie: cookie, 'X-Kanban-CSRF': value.csrf, 'Content-Type': 'application/json', Origin: origin } }
}

async function restoreSession(origin: string, browserKey: string) {
  const response = await fetch(`${origin}/api/session`, { headers: { 'X-Kanban-Browser-Key': browserKey } })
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

test('一次性配对码写入 JSON 文件，仅允许使用一次并支持忽略大小写与横杠，重启覆盖新码且记住的浏览器自动恢复', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-browser-restart-'))
  const keyFile = join(directory, 'one_time_key.json')
  let service = await start(directory, undefined, keyFile)
  try {
    const initialFile = JSON.parse(await readFile(keyFile, 'utf8'))
    assert.match(initialFile.key, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/)
    assert.equal(initialFile.used, false)
    assert.ok(!Number.isNaN(Date.parse(initialFile.createdAt)))

    const unauth = await fetch(`${service.origin}/api/session`)
    assert.equal(unauth.status, 401)
    assert.equal((await unauth.json()).keyStatus, 'available')

    const looseInput = `  ${initialFile.key.toLowerCase().replaceAll('-', ' ')}  `
    const first = await pair(service.origin, looseInput)
    assert.match(first.browserKey, /^[a-f0-9]{64}$/)

    const usedFile = JSON.parse(await readFile(keyFile, 'utf8'))
    assert.equal(usedFile.key, initialFile.key)
    assert.equal(usedFile.used, true)
    assert.ok(!Number.isNaN(Date.parse(usedFile.usedAt)))

    const reuse = await fetch(`${service.origin}/api/pairing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: service.origin },
      body: JSON.stringify({ key: initialFile.key }),
    })
    assert.equal(reuse.status, 401)
    assert.equal((await reuse.json()).error, 'pairing_used')

    const unauthAfterUse = await fetch(`${service.origin}/api/session`)
    assert.equal(unauthAfterUse.status, 401)
    assert.equal((await unauthAfterUse.json()).keyStatus, 'used')

    assert.equal((await fetch(`${service.origin}/api/session`, { headers: { Cookie: first.cookie } })).status, 401)
    assert.equal((await fetch(`${service.origin}/api/board`, { headers: { Cookie: first.cookie } })).status, 403)
    const board = await (await fetch(`${service.origin}/api/board`, { headers: first.headers })).json()

    await service.close()
    service = await start(directory, undefined, keyFile)
    const refreshedFile = JSON.parse(await readFile(keyFile, 'utf8'))
    assert.notEqual(refreshedFile.key, initialFile.key)
    assert.equal(refreshedFile.used, false)
    assert.equal(refreshedFile.usedAt, undefined)

    assert.equal((await fetch(`${service.origin}/api/board`, { headers: { ...first.headers, Origin: service.origin } })).status, 401)
    const restored = await restoreSession(service.origin, first.browserKey)
    assert.equal(restored.browserKey, undefined)
    assert.deepEqual(await (await fetch(`${service.origin}/api/board`, { headers: restored.headers })).json(), board)
    assert.equal(JSON.parse(await readFile(keyFile, 'utf8')).used, false)

    const listed = await (await fetch(`${service.origin}/api/browsers`, { headers: restored.headers })).json()
    assert.equal(listed.browsers.length, 1)
    assert.equal(listed.browsers[0].current, true)
    const reused = await fetch(`${service.origin}/api/session`, { headers: { Cookie: restored.cookie, 'X-Kanban-Browser-Key': first.browserKey } })
    assert.equal(reused.headers.get('set-cookie'), null)
    assert.equal((await reused.json() as { csrf: string }).csrf, restored.csrf)
  } finally { await service.close(); await rm(directory, { recursive: true }) }
})

test('撤销浏览器使其所有会话及恢复凭证失效，其他浏览器不受影响且重启保持撤销', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-browser-revoke-'))
  let service = await start(directory, 'ABCD-EFGH-2345')
  try {
    const first = await pair(service.origin, 'ABCD-EFGH-2345')
    await service.close()
    service = await start(directory, 'WXYZ-6789-ABCD')
    const other = await pair(service.origin, 'WXYZ-6789-ABCD')
    const firstRestored = await restoreSession(service.origin, first.browserKey)
    const secondSession = await restoreSession(service.origin, first.browserKey)
    const listed = await (await fetch(`${service.origin}/api/browsers`, { headers: firstRestored.headers })).json()
    const currentId = listed.browsers.find((entry: { current: boolean }) => entry.current).id
    const revoke = `${service.origin}/api/browsers/${currentId}`
    assert.equal((await fetch(revoke, { method: 'DELETE', headers: { Cookie: other.cookie } })).status, 403)
    assert.equal((await fetch(revoke, { method: 'DELETE', headers: { ...other.headers, Origin: 'https://untrusted.example' } })).status, 403)
    assert.equal((await fetch(revoke, { method: 'DELETE', headers: other.headers })).status, 200)
    for (const headers of [firstRestored.headers, secondSession.headers]) assert.equal((await fetch(`${service.origin}/api/board`, { headers })).status, 401)
    assert.equal((await fetch(`${service.origin}/api/session`, { headers: { 'X-Kanban-Browser-Key': first.browserKey } })).status, 401)
    assert.equal((await fetch(`${service.origin}/api/board`, { headers: other.headers })).status, 200)
    await service.close()
    service = await start(directory, 'QWER-TYUP-9876')
    assert.equal((await fetch(`${service.origin}/api/session`, { headers: { 'X-Kanban-Browser-Key': first.browserKey } })).status, 401)
    const restoredOther = await restoreSession(service.origin, other.browserKey)
    const remaining = await (await fetch(`${service.origin}/api/browsers`, { headers: restoredOther.headers })).json()
    const ownRevoke = await fetch(`${service.origin}/api/browsers/${remaining.browsers[0].id}`, { method: 'DELETE', headers: restoredOther.headers })
    assert.equal(ownRevoke.status, 200)
    assert.match(ownRevoke.headers.get('set-cookie')!, /Max-Age=0/)
    assert.equal((await fetch(`${service.origin}/api/board`, { headers: restoredOther.headers })).status, 401)
  } finally { await service.close(); await rm(directory, { recursive: true }) }
})

test('配对接口拒绝跨来源、Agent、异常参数和旧配对路径，并发提交仅一次成功', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-pairing-guard-'))
  const service = await start(directory, 'MNPQ-RSTU-2345')
  try {
    const path = `${service.origin}/api/pairing`
    const init = { method: 'POST', body: JSON.stringify({ key: 'MNPQ-RSTU-2345' }), headers: { 'Content-Type': 'application/json', Origin: service.origin } }
    assert.equal((await fetch(path, { ...init, headers: { 'Content-Type': 'application/json' } })).status, 403)
    assert.equal((await fetch(path, { ...init, headers: { ...init.headers, Origin: 'https://untrusted.example' } })).status, 403)
    assert.equal((await fetch(path, { ...init, headers: { ...init.headers, Authorization: 'Bearer agent' } })).status, 403)
    for (const body of [{ key: 'MNPQ-RSTU-2345', extra: true }, { key: '' }, { key: '   ' }, {}]) {
      assert.equal((await fetch(path, { ...init, body: JSON.stringify(body) })).status, 400)
    }
    assert.equal((await fetch(`${service.origin}/api/pairing/confirm`, { ...init, body: '{"code":"123456"}' })).status, 401)
    assert.equal((await fetch(`${service.origin}/api/pairing/request`, { ...init, body: '{}' })).status, 401)

    const results = await Promise.all([fetch(path, init), fetch(path, init), fetch(path, init)])
    assert.equal(results.filter((entry) => entry.status === 200).length, 1)
    assert.equal(results.filter((entry) => entry.status === 401).length, 2)
    assert.equal(service.browsers.list().length, 1)
  } finally { await service.close(); await rm(directory, { recursive: true }) }
})

test('配对码输错不立即消耗，连续错误 5 次后作废并落盘，正确码也不再可用', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-pairing-lockout-'))
  const keyFile = join(directory, 'one_time_key.json')
  const service = await start(directory, 'HJKM-NPQR-6789', keyFile)
  try {
    const submit = (key: string) => fetch(`${service.origin}/api/pairing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: service.origin },
      body: JSON.stringify({ key }),
    })
    for (let attempt = 1; attempt <= 4; attempt++) {
      const wrong = await submit('WRONG-CODE-0000')
      assert.equal(wrong.status, 401)
      const body = await wrong.json() as { error: string; message: string }
      assert.equal(body.error, 'pairing_invalid')
      assert.match(body.message, new RegExp(`还剩 ${5 - attempt} 次`))
    }
    const fifth = await submit('WRONG-CODE-0000')
    assert.equal(fifth.status, 401)
    assert.equal((await fifth.json()).error, 'pairing_invalidated')

    const persisted = JSON.parse(await readFile(keyFile, 'utf8'))
    assert.equal(persisted.used, false)
    assert.equal(persisted.invalidated, true)
    assert.ok(!Number.isNaN(Date.parse(persisted.invalidatedAt)))

    const validAfterLockout = await submit('HJKM-NPQR-6789')
    assert.equal(validAfterLockout.status, 401)
    assert.equal((await validAfterLockout.json()).error, 'pairing_invalidated')
    assert.deepEqual(service.browsers.list(), [])
  } finally { await service.close(); await rm(directory, { recursive: true }) }
})

test('凭证落盘期间连接断开会撤销刚签发的条目且不消耗一次性配对码', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-pairing-abort-'))
  const keyFile = join(directory, 'one_time_key.json')
  const service = await start(directory, 'QRST-UVWX-2345', keyFile)
  let written!: () => void
  let resume!: () => void
  let cleaned!: () => void
  const saved = new Promise<void>((resolve) => { written = resolve })
  const continued = new Promise<void>((resolve) => { resume = resolve })
  const revoked = new Promise<void>((resolve) => { cleaned = resolve })
  const issue = service.browsers.issue.bind(service.browsers)
  const revoke = service.browsers.revoke.bind(service.browsers)
  let intercept = true
  service.browsers.issue = async (agent) => {
    const entry = await issue(agent)
    if (intercept) { intercept = false; written(); await continued }
    return entry
  }
  service.browsers.revoke = async (id) => { await revoke(id); cleaned() }
  try {
    const controller = new AbortController()
    const pending = fetch(`${service.origin}/api/pairing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: service.origin },
      body: JSON.stringify({ key: 'QRST-UVWX-2345' }),
      signal: controller.signal,
    })
    await saved
    controller.abort()
    await assert.rejects(pending, { name: 'AbortError' })
    await new Promise((resolve) => setTimeout(resolve, 30))
    resume()
    await revoked
    assert.deepEqual(service.browsers.list(), [])
    assert.equal(JSON.parse(await readFile(keyFile, 'utf8')).used, false)
    const paired = await pair(service.origin, 'QRST-UVWX-2345')
    assert.match(paired.browserKey, /^[a-f0-9]{64}$/)
    assert.equal(JSON.parse(await readFile(keyFile, 'utf8')).used, true)
  } finally { resume(); await service.close(); await rm(directory, { recursive: true }) }
})

test('已配对浏览器可在活跃执行期间免重启重新生成配对码，严格校验会话与来源，支持耗尽或锁定后签发新浏览器', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-pairing-reissue-'))
  const keyFile = join(directory, 'one_time_key.json')
  const busyCodex = {
    async prepareRestart() { throw new BoardError(409, 'codex_busy', '存在正在运行的执行任务，禁止重启。') },
    async cancelRestart() {},
  } as unknown as CodexService
  const service = await start(directory, '2345-6789-ABCD', keyFile, { codex: busyCodex, onRestart: () => {} })
  try {
    const reissueUrl = `${service.origin}/api/browsers/pairing-key`
    assert.equal((await fetch(reissueUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: service.origin }, body: '{}' })).status, 401)

    const first = await pair(service.origin, '2345-6789-ABCD')
    assert.equal(JSON.parse(await readFile(keyFile, 'utf8')).used, true)
    assert.equal((await fetch(`${service.origin}/api/restart`, { method: 'POST', headers: first.headers, body: '{}' })).status, 409)

    assert.equal((await fetch(reissueUrl, { method: 'GET', headers: first.headers })).status, 405)
    assert.equal((await fetch(reissueUrl, { method: 'POST', headers: { Cookie: first.cookie, Origin: service.origin }, body: '{}' })).status, 403)
    assert.equal((await fetch(reissueUrl, { method: 'POST', headers: { Cookie: first.cookie, 'X-Kanban-CSRF': first.csrf, 'Content-Type': 'application/json' }, body: '{}' })).status, 403)
    assert.equal((await fetch(reissueUrl, { method: 'POST', headers: { ...first.headers, Origin: 'https://evil.example' }, body: '{}' })).status, 403)
    assert.equal((await fetch(reissueUrl, { method: 'POST', headers: { ...first.headers, Authorization: 'Bearer agent' }, body: '{}' })).status, 403)
    assert.equal((await fetch(reissueUrl, { method: 'POST', headers: first.headers, body: '{"extra":1}' })).status, 400)

    const issuedRes = await fetch(reissueUrl, { method: 'POST', headers: first.headers, body: '{}' })
    assert.equal(issuedRes.status, 200)
    const issued = await issuedRes.json() as { key: string; createdAt: string }
    assert.match(issued.key, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/)
    assert.notEqual(issued.key, '2345-6789-ABCD')
    const diskAfterFirst = JSON.parse(await readFile(keyFile, 'utf8'))
    assert.equal(diskAfterFirst.key, issued.key)
    assert.equal(diskAfterFirst.used, false)
    assert.equal(diskAfterFirst.usedAt, undefined)

    // 连续输错 5 次触发锁定后，已配对浏览器再次重新生成即可恢复可用并完成第二台浏览器配对
    for (let i = 0; i < 5; i++) {
      const wrong = await fetch(`${service.origin}/api/pairing`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: service.origin },
        body: JSON.stringify({ key: 'ZZZZ-ZZZZ-ZZZZ' }),
      })
      assert.equal(wrong.status, 401)
    }
    assert.equal(JSON.parse(await readFile(keyFile, 'utf8')).invalidated, true)

    const secondIssueRes = await fetch(reissueUrl, { method: 'POST', headers: first.headers, body: '{}' })
    assert.equal(secondIssueRes.status, 200)
    const secondIssued = await secondIssueRes.json() as { key: string }
    const diskAfterSecond = JSON.parse(await readFile(keyFile, 'utf8'))
    assert.equal(diskAfterSecond.key, secondIssued.key)
    assert.equal(diskAfterSecond.used, false)
    assert.equal(diskAfterSecond.invalidated, undefined)

    const secondBrowser = await pair(service.origin, secondIssued.key)
    assert.match(secondBrowser.browserKey, /^[a-f0-9]{64}$/)
    assert.equal(service.browsers.list().length, 2)
  } finally { await service.close(); await rm(directory, { recursive: true }) }
})
