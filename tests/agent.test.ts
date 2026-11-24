import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { AgentRegistry, executeAgentTool } from '../server/agents.ts'
import { BoardStore } from '../server/store.ts'
import { createBoardServer } from '../server/http.ts'
import { createDemoBoard } from '../src/data.ts'

test('标准 MCP 客户端：项目授权、工具链、字段/版本/人工状态边界、撤销', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-agent-'))
  const store = await BoardStore.open(directory)
  await store.replace(0, createDemoBoard())
  const agents = await AgentRegistry.open(directory)
  const credential = await agents.issue('测试 Codex', ['kanban'])
  assert.equal((await readFile(join(directory, 'agents.json'), 'utf8')).includes(credential.token), false)
  const restored = await AgentRegistry.open(directory)
  assert.deepEqual(restored.authenticate(credential.token).projectIds, ['kanban'])
  const server = createBoardServer(store, undefined, { uiKey: 'human-test', agents })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const client = new Client({ name: 'kanban-test', version: '1.0.0' })
  const transport = new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${credential.token}` } } })
  const call = async (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args })
  const value = (result: Awaited<ReturnType<typeof call>>) => JSON.parse((result.content as { text: string }[])[0].text)
  try {
    assert.equal((await fetch(`${origin}/api/session`)).status, 401)
    assert.equal((await fetch(`${origin}/api/session`, { headers: { Authorization: `Bearer ${credential.token}` } })).status, 403)
    assert.equal((await fetch(`${origin}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 401)
    await client.connect(transport)
    assert.equal((await client.listTools()).tools.length, 10)
    const listed = value(await call('taskboard_list', {}))
    assert.ok(listed.tasks.length > 0)
    assert.ok(listed.tasks.every((task: { projectId: string }) => task.projectId === 'kanban'))
    const foreign = store.snapshot().tasks.find((task) => task.projectId === 'design')!
    assert.equal((await call('taskboard_get', { taskId: foreign.id })).isError, true)
    assert.equal((await call('taskboard_list', { projectId: 'design' })).isError, true)
    const operationId = randomUUID()
    let task = value(await call('taskboard_create', { title: 'Agent 工具链', description: '原始需求', projectId: 'kanban', operationId })).task
    assert.equal(task.version, 1)
    assert.equal(value(await call('taskboard_create', { title: 'Agent 工具链', description: '原始需求', projectId: 'kanban', operationId })).task.id, task.id)
    assert.equal((await call('taskboard_create', { title: '禁止直接完成', projectId: 'kanban', status: 'done', operationId: randomUUID() })).isError, true)
    const before = store.snapshot()
    for (const extra of [{ description: '覆盖需求' }, { checklist: [] }, { permission: 'full' }, { actor: 'human' }, { projectId: 'design' }, { modelId: 'coding' }]) {
      assert.equal((await call('taskboard_update_title', { taskId: task.id, expectedVersion: task.version, title: '越权', operationId: randomUUID(), ...extra })).isError, true)
    }
    assert.deepEqual(store.snapshot(), before)
    task = value(await call('taskboard_update_title', { taskId: task.id, expectedVersion: 1, title: '合法标题', operationId: randomUUID() })).task
    assert.equal(task.title, '合法标题'); assert.equal(task.description, '原始需求')
    assert.equal((await call('taskboard_move', { taskId: task.id, expectedVersion: 1, status: 'in_progress', operationId: randomUUID() })).isError, true)
    task = value(await call('taskboard_move', { taskId: task.id, expectedVersion: task.version, status: 'in_progress', operationId: randomUUID() })).task
    task = value(await call('taskboard_comment_add', { taskId: task.id, expectedVersion: task.version, text: '执行进展', operationId: randomUUID() })).task
    task = value(await call('taskboard_execution_report', { taskId: task.id, expectedVersion: task.version, summary: '自述验证', changedFiles: ['src/示例.ts'], verification: [{ command: 'npm test', result: 'passed', details: '示例反馈' }], remainingIssues: ['需要人工审查'], operationId: randomUUID() })).task
    assert.equal(task.activity.at(-1).source.kind, 'agent')
    assert.equal(task.activity.at(-1).report.verification[0].result, 'passed')
    assert.equal(value(await call('taskboard_comments', { taskId: task.id })).total, 2)
    task = value(await call('taskboard_move', { taskId: task.id, expectedVersion: task.version, status: 'in_review', operationId: randomUUID() })).task
    for (const status of ['todo', 'in_progress', 'in_acceptance', 'done']) assert.equal((await call('taskboard_move', { taskId: task.id, expectedVersion: task.version, status, operationId: randomUUID() })).isError, true)
    for (const status of ['in_acceptance', 'done'] as const) {
      await store.mutate(undefined, (board) => { board.tasks.find((entry) => entry.id === task.id)!.status = status })
      const current = store.snapshot().tasks.find((entry) => entry.id === task.id)!
      assert.equal((await call('taskboard_move', { taskId: task.id, expectedVersion: current.version, status: 'in_progress', operationId: randomUUID() })).isError, true)
      if (status === 'done') assert.equal((await call('taskboard_update_title', { taskId: task.id, expectedVersion: current.version, title: '禁止', operationId: randomUUID() })).isError, true)
    }
    await agents.revoke(credential.id)
    await assert.rejects(call('taskboard_list', {}))
  } finally {
    await client.close()
    server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done()))
    await store.close(); await rm(directory, { recursive: true })
  }
})

test('Agent 同一任务的并发写入按任务版本保护，不影响其他项目', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-agent-'))
  const store = await BoardStore.open(directory)
  try {
    await store.replace(0, createDemoBoard())
    const actor = { id: randomUUID(), label: 'test', projectIds: ['kanban'] }
    const task = store.snapshot().tasks.find((task) => task.projectId === 'kanban' && task.status === 'todo')!
    const results = await Promise.allSettled(['A', 'B'].map((title) => executeAgentTool(store, actor, 'taskboard_update_title', { taskId: task.id, expectedVersion: task.version, title, operationId: randomUUID() })))
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1)
    const foreign = store.snapshot().tasks.find((task) => task.projectId !== 'kanban')!
    await assert.rejects(executeAgentTool(store, actor, 'taskboard_comment_add', { taskId: foreign.id, expectedVersion: foreign.version, text: '越权', operationId: randomUUID() }), /授权项目/)
  } finally { await store.close(); await rm(directory, { recursive: true }) }
})

test('Agent 累积写入不能超过人工全板请求预算，拒绝保持原子性并可继续删减', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-agent-budget-'))
  const store = await BoardStore.open(directory)
  try {
    const board = createDemoBoard()
    const template = { ...board.tasks[0], description: '中'.repeat(3_000), activity: [], checklist: [] }
    board.tasks = []
    while (Buffer.byteLength(JSON.stringify(board)) < 4_940_000) board.tasks.push({ ...template, id: `seed-${board.tasks.length}` })
    await store.replace(0, board)
    const actor = { id: randomUUID(), label: 'budget-test', projectIds: ['kanban'] }
    let rejected = false
    for (let attempt = 0; attempt < 20; attempt++) {
      const before = store.snapshot()
      const persisted = await readFile(join(directory, 'board.json'), 'utf8')
      try { await executeAgentTool(store, actor, 'taskboard_create', { title: '合法小请求', description: '中'.repeat(3_000), projectId: 'kanban', operationId: randomUUID() }) }
      catch (error) {
        assert.equal((error as { code: string }).code, 'board_capacity')
        assert.deepEqual(store.snapshot(), before)
        assert.equal(await readFile(join(directory, 'board.json'), 'utf8'), persisted)
        rejected = true; break
      }
    }
    assert.equal(rejected, true)
    const current = store.snapshot()
    assert.ok(Buffer.byteLength(JSON.stringify({ board: current, expectedRevision: current.revision, operationId: randomUUID() })) < 5_000_000)
    current.tasks.pop()
    assert.equal((await store.replace(current.revision!, current, false, randomUUID())).tasks.length, current.tasks.length)
  } finally { await store.close(); await rm(directory, { recursive: true }) }
})
