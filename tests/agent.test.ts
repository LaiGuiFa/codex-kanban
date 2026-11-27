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

test('Agent 管理接口 CSRF/UUID 校验、operationId 跨任务/跨凭证隔离与重启门禁', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-agent-sec-'))
  const store = await BoardStore.open(directory)
  await store.replace(0, createDemoBoard())
  const agents = await AgentRegistry.open(directory)
  let restartRequested = false
  const server = createBoardServer(store, undefined, { uiKey: 'PAIR-1234-ABCD', agents, onRestart: () => { restartRequested = true } })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  try {
    // 1. 配对拿到人工会话 Cookie + CSRF
    const pair = await fetch(`${origin}/api/pairing`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'PAIR-1234-ABCD' }),
    })
    assert.equal(pair.status, 200)
    const { csrf } = await pair.json() as { csrf: string }
    const cookie = pair.headers.get('set-cookie')!.split(';')[0]

    // 2. GET /api/agents 缺少 CSRF 时拒绝，带 CSRF 时允许
    assert.equal((await fetch(`${origin}/api/agents`, { headers: { Cookie: cookie } })).status, 403)
    const listRes = await fetch(`${origin}/api/agents`, { headers: { Cookie: cookie, 'X-Kanban-CSRF': csrf } })
    assert.equal(listRes.status, 200)

    // 3. 签发凭证、非法 Content-Type 拒绝、非法 ID 撤销拒绝、不存在 UUID 返回 404
    assert.equal((await fetch(`${origin}/api/agents`, {
      method: 'POST',
      headers: { Cookie: cookie, 'X-Kanban-CSRF': csrf, 'Content-Type': 'application/json-evil' },
      body: JSON.stringify({ label: 'bad', projectIds: ['kanban'] }),
    })).status, 415)

    const issueRes = await fetch(`${origin}/api/agents`, {
      method: 'POST',
      headers: { Cookie: cookie, 'X-Kanban-CSRF': csrf, 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ label: '  安全测试 Agent  ', projectIds: ['kanban'] }),
    })
    assert.equal(issueRes.status, 201)
    const issued = await issueRes.json() as { id: string; label: string; token: string }
    assert.equal(issued.label, '安全测试 Agent')

    assert.equal((await fetch(`${origin}/api/agents/not-a-uuid`, {
      method: 'DELETE',
      headers: { Cookie: cookie, 'X-Kanban-CSRF': csrf },
    })).status, 404)
    assert.equal((await fetch(`${origin}/api/agents/${randomUUID()}`, {
      method: 'DELETE',
      headers: { Cookie: cookie, 'X-Kanban-CSRF': csrf },
    })).status, 404)

    // 4. 非法格式/超长 Bearer Token 被拒绝
    assert.equal((await fetch(`${origin}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${'z'.repeat(10_000)}`, 'Content-Type': 'application/json' },
      body: '{}',
    })).status, 401)

    // 5. operationId 跨任务 / 跨工具 / 跨凭证隔离，且不能复现已存在的活动 ID
    const actorA = agents.authenticate(issued.token)
    const credB = await agents.issue('Agent B', ['design'])
    const actorB = agents.authenticate(credB.token)
    const sharedOp = randomUUID()
    const kanbanTasks = store.snapshot().tasks.filter((t) => t.projectId === 'kanban' && t.status === 'todo')
    assert.ok(kanbanTasks.length >= 2)
    const [task1, task2] = kanbanTasks
    const commentRes = await executeAgentTool(store, actorA, 'taskboard_comment_add', {
      taskId: task1.id, expectedVersion: task1.version, text: '第一条评论', operationId: sharedOp,
    }) as { applied: boolean; task: { activity: Array<{ text: string }> } | null }
    assert.equal(commentRes.applied, true)
    // 用同一个 sharedOp 尝试操作另一个任务（错误 version）不得命中去重绕过检查
    await assert.rejects(executeAgentTool(store, actorA, 'taskboard_update_title', {
      taskId: task2.id, expectedVersion: 999, title: '不应命中去重', operationId: sharedOp,
    }), { code: 'task_version' })
    // 另一个 Agent 用同一 sharedOp 操作另一项目不应被 Agent A 的操作短接
    const designTask = store.snapshot().tasks.find((t) => t.projectId === 'design' && t.status !== 'done')!
    const commentB = await executeAgentTool(store, actorB, 'taskboard_comment_add', {
      taskId: designTask.id, expectedVersion: designTask.version, text: 'B 项目评论', operationId: sharedOp,
    }) as { applied: boolean; task: { activity: Array<{ text: string }> } | null }
    assert.equal(commentB.task?.activity.at(-1)?.text, 'B 项目评论')
    // 同一任务用已记录的活动 ID 调用不同工具（绕过 dedupKey）返回清晰的 duplicate_operation 错误，而非 500
    const latestTask1 = store.snapshot().tasks.find((t) => t.id === task1.id)!
    await assert.rejects(executeAgentTool(store, actorA, 'taskboard_update_title', {
      taskId: latestTask1.id, expectedVersion: latestTask1.version, title: '重复活动ID', operationId: sharedOp,
    }), { code: 'duplicate_operation' })

    // 6. 服务重启期间拒绝 /mcp 请求
    const restartRes = await fetch(`${origin}/api/restart`, {
      method: 'POST',
      headers: { Cookie: cookie, 'X-Kanban-CSRF': csrf, 'Content-Type': 'application/json' },
      body: '{}',
    })
    assert.equal(restartRes.status, 202)
    assert.equal((await fetch(`${origin}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${issued.token}`, 'Content-Type': 'application/json' },
      body: '{}',
    })).status, 503)
    assert.equal(restartRequested, true)

    // 7. 正常撤销
    assert.equal(await agents.revoke(issued.id), true)
    assert.equal(await agents.revoke(issued.id), false)
  } finally {
    server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done()))
    await store.close(); await rm(directory, { recursive: true })
  }
})
