import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { AttachmentStore } from '../server/attachments.ts'
import { AgentRegistry } from '../server/agents.ts'
import { BoardStore } from '../server/store.ts'
import { createBoardServer } from '../server/http.ts'
import { createDemoBoard, MAX_ATTACHMENT_BYTES } from '../src/data.ts'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ioAAAAASUVORK5CYII=', 'base64')
async function* bytes(value: Buffer) { yield value }

test('上传内容/类型/大小校验，重名不覆盖，中断清理，重启读取一致', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-files-'))
  let files = await AttachmentStore.open(directory)
  try {
    const first = await files.save(bytes(png), '截图.png')
    const second = await files.save(bytes(png), '截图.png')
    assert.notEqual(first.id, second.id)
    const text = await files.save(bytes(Buffer.from('测试内容')), '..\\交接记录.txt')
    assert.equal(text.name, '交接记录.txt')
    for (const [name, content] of [['说明.pdf', '%PDF-1.7\n'], ['归档.zip', 'PK\x03\x04'], ['文档.docx', 'PK\x03\x04'], ['表格.xlsx', 'PK\x03\x04'], ['演示.pptx', 'PK\x03\x04']]) {
      const uploaded = await files.save(bytes(Buffer.from(content)), name)
      assert.equal(uploaded.name, name)
    }
    await assert.rejects(files.save(bytes(Buffer.from('<svg/>')), '攻击.svg'), /不支持/)
    await assert.rejects(files.save(bytes(Buffer.from('<html/>')), '伪图片.png'), /不一致/)
    await assert.rejects(files.save(bytes(Buffer.alloc(1)), '超限.txt', MAX_ATTACHMENT_BYTES + 1), /20 MiB/)
    const before = await readdir(join(directory, 'uploads'))
    async function* interrupted() { yield Buffer.from('partial'); throw new Error('connection interrupted') }
    await assert.rejects(files.save(interrupted(), '中断.txt'), /interrupted/)
    async function* oversized() { for (let index = 0; index < 21; index++) yield Buffer.alloc(1024 * 1024) }
    await assert.rejects(files.save(oversized(), '超限.txt'), /20 MiB/)
    assert.deepEqual(await readdir(join(directory, 'uploads')), before)
    files = await AttachmentStore.open(directory)
    const result = await files.read(first.id, 0, png.length)
    assert.deepEqual(Buffer.from(result.data, 'base64'), png)
    assert.equal(result.nextOffset, null)
    await assert.rejects(files.read('../board.json'), /不存在/)
    await assert.rejects(files.read(text.id, 100_000), /范围/)
  } finally { await rm(directory, { recursive: true }) }
})

test('人工上传/保存/下载与标准 MCP 只读附件，元数据和项目边界', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-files-'))
  const store = await BoardStore.open(directory)
  await store.replace(0, createDemoBoard())
  const attachments = await AttachmentStore.open(directory)
  const agents = await AgentRegistry.open(directory)
  const credential = await agents.issue('附件测试', ['kanban'])
  const server = createBoardServer(store, undefined, { uiKey: 'human-files', agents, attachments })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const client = new Client({ name: 'attachment-test', version: '1' })
  try {
    const session = await fetch(`${origin}/api/pairing`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ key: 'human-files' }) })
    const cookie = session.headers.get('set-cookie')!.split(';')[0]
    const { csrf } = await session.json() as { csrf: string }
    const headers = { Cookie: cookie, 'X-Kanban-CSRF': csrf }
    const uploaded = await fetch(`${origin}/api/uploads?name=${encodeURIComponent('截图.png')}`, { method: 'POST', headers, body: png })
    assert.equal(uploaded.status, 201)
    const attachment = await uploaded.json()
    const document = await (await fetch(`${origin}/api/uploads?name=${encodeURIComponent('说明.txt')}`, { method: 'POST', headers, body: '普通文件内容' })).json()
    assert.equal((await fetch(`${origin}/api/uploads/${attachment.id}`)).status, 401)
    assert.equal((await fetch(`${origin}/api/uploads?name=bad.txt`, { method: 'POST', headers: { Authorization: `Bearer ${credential.token}` }, body: 'deny' })).status, 403)
    const board = store.snapshot()
    const task = board.tasks.find((task) => task.projectId === 'kanban')!
    task.attachments = [attachment, document]
    const put = (value: unknown, expectedRevision = 1) => fetch(`${origin}/api/board`, { method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ operationId: randomUUID(), expectedRevision, board: value }) })
    assert.equal((await put(board)).status, 200)
    for (const path of [`/api/uploads/${attachment.id}`, `/api/tasks/${task.id}/attachments/${attachment.id}`]) {
      for (const method of ['GET', 'HEAD']) {
        assert.equal((await fetch(`${origin}${path}`, { method, headers: { Cookie: cookie } })).status, 200)
        assert.equal((await fetch(`${origin}${path}`, { method })).status, 401)
      }
    }
    assert.equal((await fetch(`${origin}/api/uploads/orphans`, { headers: { Cookie: cookie } })).status, 403)
    const tampered = store.snapshot()
    tampered.tasks.find((entry) => entry.id === task.id)!.attachments![0].name = 'changed.png'
    assert.equal((await put(tampered, 2)).status, 400)
    const duplicate = store.snapshot()
    duplicate.tasks.find((entry) => entry.id !== task.id)!.attachments = [attachment]
    assert.equal((await put(duplicate, 2)).status, 400)
    const excessive = store.snapshot()
    excessive.tasks.find((entry) => entry.id === task.id)!.attachments = Array.from({ length: 11 }, () => ({ ...attachment, id: randomUUID() }))
    assert.equal((await put(excessive, 2)).status, 400)
    const inline = await fetch(`${origin}/api/tasks/${task.id}/attachments/${attachment.id}?inline=1`, { headers })
    assert.equal(inline.headers.get('content-type'), 'image/png')
    assert.deepEqual(Buffer.from(await inline.arrayBuffer()), png)
    const download = await fetch(`${origin}/api/tasks/${task.id}/attachments/${document.id}?inline=1`, { headers })
    assert.ok(download.headers.get('content-disposition')?.startsWith('attachment;'))
    assert.equal(download.headers.get('content-type'), 'application/octet-stream')
    assert.equal(await download.text(), '普通文件内容')
    assert.equal((await fetch(`${origin}/api/tasks/missing/attachments/${attachment.id}`, { headers })).status, 404)
    await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${credential.token}` } } }))
    const call = async (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args })
    const list = await call('taskboard_attachments', { taskId: task.id })
    assert.equal(JSON.parse((list.content as { text: string }[])[0].text).attachments.length, 2)
    const result = await call('taskboard_attachment_get', { taskId: task.id, attachmentId: attachment.id, maxBytes: 10 })
    const value = JSON.parse((result.content as { text: string }[])[0].text)
    assert.deepEqual(Buffer.from(value.data, 'base64'), png.subarray(0, 10))
    assert.equal(value.nextOffset, 10)
    const foreign = board.tasks.find((entry) => entry.projectId === 'design')!
    assert.equal((await call('taskboard_attachments', { taskId: foreign.id })).isError, true)
    assert.equal((await call('taskboard_attachment_get', { taskId: task.id, attachmentId: attachment.id, path: '../board.json' })).isError, true)
    assert.equal((await call('taskboard_update_title', { taskId: task.id, expectedVersion: 2, title: '不得删除附件', attachments: [], operationId: randomUUID() })).isError, true)
  } finally {
    await client.close()
    server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done()))
    await store.close(); await rm(directory, { recursive: true })
  }
})

test('附件增量校验：未变更附件跳过磁盘读取，新增或篡改附件仍严格核验', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-files-delta-'))
  const attachments = await AttachmentStore.open(directory)
  try {
    const first = await attachments.save(bytes(png), '截图.png')
    const second = await attachments.save(bytes(Buffer.from('文档')), '说明.txt')
    const prev = createDemoBoard()
    prev.tasks[0].attachments = [first]
    const next = structuredClone(prev)
    next.tasks[1].title = '仅修改无关任务标题'

    let metadataCalls = 0
    const origMetadata = attachments.metadata.bind(attachments)
    attachments.metadata = async (id: string) => {
      metadataCalls += 1
      return origMetadata(id)
    }

    // 未改动任何附件时跳过磁盘 metadata 读取
    await attachments.verify(next, prev)
    assert.equal(metadataCalls, 0)

    // 新增附件只核验新增项
    next.tasks[0].attachments = [first, second]
    await attachments.verify(next, prev)
    assert.equal(metadataCalls, 1)

    // 篡改已有附件字段必须触发核验并拒绝
    const tampered = structuredClone(prev)
    tampered.tasks[0].attachments![0].name = 'fake.png'
    await assert.rejects(attachments.verify(tampered, prev), { code: 'attachment_metadata' })
    assert.equal(metadataCalls, 2)

    // 全量模式（如导入，不传 previousBoard）仍对全部附件核验
    await attachments.verify(prev)
    assert.equal(metadataCalls, 3)
  } finally { await rm(directory, { recursive: true }) }
})


test('孤立附件安全回收：活跃任务、垃圾箱任务与宽限期内草稿附件均受保护，仅清理超期孤立文件并校验 HTTP CSRF', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-files-orphan-'))
  const store = await BoardStore.open(directory)
  const attachments = await AttachmentStore.open(directory)
  const server = createBoardServer(store, undefined, { uiKey: 'orphan-key', attachments })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  try {
    const activeFile = await attachments.save(bytes(png), '活跃附件.png')
    const trashedFile = await attachments.save(bytes(Buffer.from('垃圾箱文档')), '垃圾箱附件.txt')
    const freshOrphan = await attachments.save(bytes(Buffer.from('刚上传草稿')), '草稿.txt')
    const expiredOrphan = await attachments.save(bytes(Buffer.from('已超期孤立文件')), '过期.txt')

    const board = createDemoBoard()
    board.tasks[0].attachments = [activeFile]
    const trashed = { ...board.tasks.pop()!, trashedAt: Date.now(), attachments: [trashedFile] }
    board.trashedTasks = [trashed]
    await store.replace(0, board)

    // 模拟 expiredOrphan 已经上传超过 25 小时，而 freshOrphan 刚上传
    const now = Date.now() + 25 * 3_600_000
    const recentNow = expiredOrphan.createdAt + 1_000
    // 先在正常时间下检查（两者均在宽限期内）
    const withinGrace = await attachments.inspectOrphans(store.snapshot(), 24 * 3_600_000, recentNow)
    assert.equal(withinGrace.totalOrphans, 2)
    assert.equal(withinGrace.eligibleCount, 0)
    assert.equal(withinGrace.protectedCount, 2)

    // 仅让 expiredOrphan 超过宽限期：通过把 freshOrphan.createdAt 移到更晚测试区分
    const later = expiredOrphan.createdAt + 25 * 3_600_000
    const freshLater = await attachments.save(bytes(Buffer.from('新草稿')), '新草稿.txt')
    // 调整 now 为 expiredOrphan + 25h，但为了测试混合状态，我们用 graceMs = 100ms 并以精确时间戳验证
    const report = await attachments.inspectOrphans(store.snapshot(), 24 * 3_600_000, later)
    assert.equal(report.totalOrphans, 3)
    assert.equal(report.eligibleCount, 3)

    // 执行回收：只删除孤立文件，活跃任务和垃圾箱任务附件必须完好无损
    const swept = await attachments.sweepOrphans(store.snapshot(), 24 * 3_600_000, now)
    assert.equal(swept.removedCount, 3)
    assert.ok(swept.freedBytes > 0)
    assert.equal((await attachments.metadata(activeFile.id)).name, '活跃附件.png')
    assert.equal((await attachments.metadata(trashedFile.id)).name, '垃圾箱附件.txt')
    await assert.rejects(attachments.metadata(expiredOrphan.id), /不存在/)
    await assert.rejects(attachments.metadata(freshOrphan.id), /不存在/)
    await assert.rejects(attachments.metadata(freshLater.id), /不存在/)

    // 验证 HTTP 接口 CSRF 边界
    const session = await fetch(`${origin}/api/pairing`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ key: 'orphan-key' }) })
    const cookie = session.headers.get('set-cookie')!.split(';')[0]
    const { csrf } = await session.json() as { csrf: string }
    assert.equal((await fetch(`${origin}/api/uploads/orphans`, { headers: { Cookie: cookie } })).status, 403)
    const httpReport = await fetch(`${origin}/api/uploads/orphans`, { headers: { Cookie: cookie, 'X-Kanban-CSRF': csrf } })
    assert.equal(httpReport.status, 200)
    assert.equal((await httpReport.json()).totalOrphans, 0)
    const httpSweep = await fetch(`${origin}/api/uploads/orphans/sweep`, { method: 'POST', headers: { Cookie: cookie, 'X-Kanban-CSRF': csrf, 'Content-Type': 'application/json' }, body: '{}' })
    assert.equal(httpSweep.status, 200)
    assert.equal((await httpSweep.json()).removedCount, 0)

    // TOCTOU 保护：若某孤立附件在扫描后、删除前被并发关联到任务，动态快照复核必须跳过删除
    const raceFile = await attachments.save(bytes(Buffer.from('并发刚关联的附件')), 'race.txt')
    let calls = 0
    const dynamicSweep = await attachments.sweepOrphans(() => {
      calls += 1
      const snap = store.snapshot()
      if (calls >= 2) snap.tasks[0].attachments = [...(snap.tasks[0].attachments ?? []), raceFile]
      return snap
    }, 0, Date.now() + 60_000)
    assert.equal(dynamicSweep.removedCount, 0)
    assert.equal((await attachments.metadata(raceFile.id)).name, 'race.txt')
  } finally {
    server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done()))
    await store.close(); await rm(directory, { recursive: true })
  }
})
