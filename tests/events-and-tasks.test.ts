import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { BoardStore } from '../server/store.ts'
import { BrowserRegistry } from '../server/browsers.ts'
import { AgentRegistry } from '../server/agents.ts'
import { createBoardServer } from '../server/http.ts'
import { createDemoBoard } from '../src/data.ts'

async function startTestServer() {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-opt06-'))
  const store = await BoardStore.open(directory)
  await store.replace(0, createDemoBoard())
  const browsers = await BrowserRegistry.open(directory)
  const agents = await AgentRegistry.open(directory)
  const agentCred = await agents.issue('SSE 测试 Agent', ['kanban'])
  const server = createBoardServer(store, undefined, { uiKey: 'opt06-key', browsers, agents })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const pairRes = await fetch(`${origin}/api/pairing`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ key: 'opt06-key' }),
  })
  assert.equal(pairRes.status, 200)
  const cookie = pairRes.headers.get('set-cookie')!.split(';')[0]
  const { csrf } = await pairRes.json() as { csrf: string; browserKey: string }
  const browserId = browsers.list()[0].id
  return {
    directory,
    store,
    browsers,
    agents,
    agentToken: agentCred.token,
    server,
    origin,
    cookie,
    csrf,
    browserId,
    headers: { Cookie: cookie, 'X-Kanban-CSRF': csrf, 'Content-Type': 'application/json', Origin: origin },
    async close() {
      server.closeAllConnections()
      await new Promise<void>((done) => server.close(() => done()))
      await store.close()
      await rm(directory, { recursive: true })
    },
  }
}

test('所有敏感 JSON GET 默认要求 CSRF，合法认证仍进入对应接口', async () => {
  const env = await startTestServer()
  try {
    for (const path of ['/api/restart', '/api/board', '/api/codex/queue', '/api/codex/models', '/api/projects/kanban/codex/models', '/api/tasks/KB-001/codex/runs', '/api/tasks/KB-001/reviews', '/api/projects/kanban/git', '/api/projects/kanban/git/patch', '/api/uploads/orphans']) {
      for (const token of [undefined, 'wrong-csrf']) {
        const response = await fetch(`${env.origin}${path}`, { headers: { Cookie: env.cookie, ...(token ? { 'X-Kanban-CSRF': token } : {}) } })
        assert.equal(response.status, 403, path)
        assert.equal((await response.json() as { error: string }).error, 'csrf', path)
      }
      const allowed = await fetch(`${env.origin}${path}`, { headers: env.headers })
      assert.notEqual(allowed.status, 401, path)
      if (allowed.status === 403) assert.notEqual((await allowed.json() as { error: string }).error, 'csrf', path)
    }
  } finally { await env.close() }
})

test('交接接口仅人工会话可写，校验 CSRF、版本和幂等；保存不流转任务', async () => {
  const env = await startTestServer()
  try {
    const task = env.store.snapshot().tasks[0]
    const path = `${env.origin}/api/tasks/${task.id}/coordination`
    const payload = { expectedVersion: task.version, operationId: randomUUID(), coordination: { group: '关联迁移', decisions: [
      { id: 'C4', topic: '字段', conclusion: '仅传 vtPatno', status: 'confirmed' },
    ] } }
    const body = JSON.stringify(payload)
    assert.equal((await fetch(path, { method: 'POST', headers: { Origin: env.origin, 'Content-Type': 'application/json' }, body })).status, 401)
    assert.equal((await fetch(path, { method: 'POST', headers: { Origin: env.origin, Cookie: env.cookie, 'Content-Type': 'application/json' }, body })).status, 403)
    assert.equal((await fetch(path, { method: 'POST', headers: { Origin: env.origin, Authorization: `Bearer ${env.agentToken}`, 'Content-Type': 'application/json' }, body })).status, 403)
    assert.equal((await fetch(path, { method: 'POST', headers: env.headers, body })).status, 200)
    const saved = env.store.snapshot()
    assert.equal(saved.tasks[0].status, task.status)
    assert.deepEqual(saved.tasks[0].coordination, payload.coordination)
    assert.equal((await fetch(path, { method: 'POST', headers: env.headers, body })).status, 200)
    assert.deepEqual(env.store.snapshot(), saved)
    assert.equal((await fetch(path, { method: 'POST', headers: env.headers, body: JSON.stringify({ ...payload, operationId: randomUUID() }) })).status, 409)
    const invalid = { expectedVersion: saved.tasks[0].version, operationId: randomUUID(), coordination: { dependencies: [{ taskId: task.id, readyWhen: 'handoff', requirement: '错误自身依赖' }] } }
    assert.equal((await fetch(path, { method: 'POST', headers: env.headers, body: JSON.stringify(invalid) })).status, 400)
    assert.deepEqual(env.store.snapshot(), saved)
  } finally { await env.close() }
})

test('整板 PUT 不能绕过审查/验收，覆盖活跃任务及垃圾箱的同 ID 流转', async () => {
  const env = await startTestServer()
  try {
    const put = (board: ReturnType<typeof env.store.snapshot>) => fetch(`${env.origin}/api/board`, {
      method: 'PUT', headers: env.headers,
      body: JSON.stringify({ board, expectedRevision: env.store.snapshot().revision, operationId: randomUUID() }),
    })
    for (const [from, to] of [['todo', 'done'], ['in_progress', 'in_acceptance'], ['in_review', 'todo'], ['in_acceptance', 'done']] as const) {
      for (const previousTrash of [false, true]) for (const nextTrash of [false, true]) {
        await env.store.mutate(undefined, (board) => {
          const task = { ...[...board.tasks, ...(board.trashedTasks ?? [])][0], status: from }
          board.tasks = previousTrash ? [] : [task]
          board.trashedTasks = previousTrash ? [{ ...task, trashedAt: Date.now() }] : []
        })
        const before = env.store.snapshot()
        const next = structuredClone(before)
        const task = { ...[...next.tasks, ...(next.trashedTasks ?? [])][0], status: to }
        next.tasks = nextTrash ? [] : [task]
        next.trashedTasks = nextTrash ? [{ ...task, trashedAt: Date.now() }] : []
        const denied = await put(next)
        assert.equal(denied.status, 409, `${from} -> ${to}, trash ${previousTrash} -> ${nextTrash}`)
        assert.equal((await denied.json() as { error: string }).error, 'workflow_decision_required')
        assert.deepEqual(env.store.snapshot(), before)
      }
    }
    // 同状态移入、还原、内容修改及新建任务仍可用。
    const same = env.store.snapshot()
    same.tasks = [...same.trashedTasks!]
    same.trashedTasks = []
    assert.equal((await put(same)).status, 200)
    const editing = env.store.snapshot()
    editing.tasks[0].title = '正常编辑标题'
    assert.equal((await put(editing)).status, 200)
    for (const status of ['saved', 'todo', 'in_progress', 'in_review', 'in_acceptance', 'done'] as const) {
      const next = env.store.snapshot()
      next.tasks.push({ ...structuredClone(next.tasks[0]), id: `new-${status}`, status })
      assert.equal((await put(next)).status, 200, status)
    }
  } finally { await env.close() }
})

test('SSE /api/events 校验会话与人机隔离，实时推送台账变更并在撤销凭证后立即断开', async () => {
  const env = await startTestServer()
  try {
    assert.equal((await fetch(`${env.origin}/api/events`)).status, 401)
    assert.equal((await fetch(`${env.origin}/api/events`, {
      headers: { Authorization: `Bearer ${env.agentToken}` },
    })).status, 403)

    const controller = new AbortController()
    const sseRes = await fetch(`${env.origin}/api/events`, {
      headers: { Cookie: env.cookie },
      signal: controller.signal,
    })
    assert.equal(sseRes.status, 200)
    assert.match(sseRes.headers.get('content-type') ?? '', /text\/event-stream/)

    const reader = sseRes.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    const readUntil = async (needle: string) => {
      const deadline = Date.now() + 5000
      while (!buffer.includes(needle)) {
        if (Date.now() > deadline) throw new Error(`等待 SSE 内容超时：${needle}，已收到：${buffer}`)
        const chunk = await reader.read()
        if (chunk.done) break
        buffer += decoder.decode(chunk.value, { stream: true })
      }
      return buffer
    }

    await readUntil('event: ready')
    assert.match(buffer, /"revision":1/)

    // 触发一次台账修改，SSE 应立即推送 event: board
    await env.store.mutate(undefined, (draft) => {
      draft.tasks[0].title = 'SSE 触发变更'
    })
    await readUntil('event: board')
    assert.match(buffer, /"revision":2/)

    // 撤销当前浏览器凭证后，SSE 连接应被服务端主动关闭
    const revokeRes = await fetch(`${env.origin}/api/browsers/${env.browserId}`, {
      method: 'DELETE',
      headers: { Cookie: env.cookie, 'X-Kanban-CSRF': env.csrf },
    })
    assert.equal(revokeRes.status, 200)

    const closed = await Promise.race([
      (async () => {
        while (true) {
          const { done } = await reader.read()
          if (done) return true
        }
      })(),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000)),
    ])
    assert.equal(closed, true)
    controller.abort()
  } finally {
    await env.close()
  }
})

test('任务级细粒度写 API：不同任务并发写入不冲突、同任务版本校验与幂等生效、工作流与垃圾箱边界完整', async () => {
  const env = await startTestServer()
  try {
    const initial = env.store.snapshot()
    const taskA = initial.tasks.find((t) => t.status === 'todo')!
    const taskB = initial.tasks.find((t) => t.status === 'in_review' && t.checklist.length > 0)!
    assert.ok(taskA && taskB && taskA.id !== taskB.id)

    // 缺少 CSRF 或携带 Agent 凭证必须拒绝
    assert.equal((await fetch(`${env.origin}/api/tasks/${taskA.id}/comments`, {
      method: 'POST',
      headers: { Cookie: env.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedVersion: taskA.version, operationId: randomUUID(), text: '无 CSRF' }),
    })).status, 403)
    assert.equal((await fetch(`${env.origin}/api/tasks/${taskA.id}/comments`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.agentToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedVersion: taskA.version, operationId: randomUUID(), text: 'Agent 越权' }),
    })).status, 403)

    // 使用初始快照中的任务版本并发操作两个不同任务，都不应因全板 revision 变化触发 409
    const commentOp = randomUUID()
    const toggleOp = randomUUID()
    const [commentRes, toggleRes] = await Promise.all([
      fetch(`${env.origin}/api/tasks/${taskA.id}/comments`, {
        method: 'POST',
        headers: env.headers,
        body: JSON.stringify({ expectedVersion: taskA.version, operationId: commentOp, text: '细粒度评论' }),
      }),
      fetch(`${env.origin}/api/tasks/${taskB.id}/checklist/${taskB.checklist[0].id}/toggle`, {
        method: 'POST',
        headers: env.headers,
        body: JSON.stringify({ expectedVersion: taskB.version, operationId: toggleOp }),
      }),
    ])
    assert.equal(commentRes.status, 200)
    assert.equal(toggleRes.status, 200)

    // 同一 operationId 重试不重复写入评论
    const retryRes = await fetch(`${env.origin}/api/tasks/${taskA.id}/comments`, {
      method: 'POST',
      headers: env.headers,
      body: JSON.stringify({ expectedVersion: taskA.version, operationId: commentOp, text: '细粒度评论' }),
    })
    assert.equal(retryRes.status, 200)
    const afterRetry = env.store.snapshot().tasks.find((t) => t.id === taskA.id)!
    assert.equal(afterRetry.activity.filter((ev) => ev.text === '细粒度评论').length, 1)

    // 同任务旧版本号触发 409 task_version
    const staleRes = await fetch(`${env.origin}/api/tasks/${taskA.id}/comments`, {
      method: 'POST',
      headers: env.headers,
      body: JSON.stringify({ expectedVersion: taskA.version, operationId: randomUUID(), text: '旧版本评论' }),
    })
    assert.equal(staleRes.status, 409)

    // transition 边界：待审查不能直接 move 跳过确认；退回必填原因；审查通过进入待验收
    const freshB = env.store.snapshot().tasks.find((t) => t.id === taskB.id)!
    assert.equal((await fetch(`${env.origin}/api/tasks/${freshB.id}/transition`, {
      method: 'POST',
      headers: env.headers,
      body: JSON.stringify({ mode: 'move', expectedVersion: freshB.version, operationId: randomUUID(), to: 'in_acceptance' }),
    })).status, 409)
    assert.equal((await fetch(`${env.origin}/api/tasks/${freshB.id}/transition`, {
      method: 'POST',
      headers: env.headers,
      body: JSON.stringify({ mode: 'decision', expectedVersion: freshB.version, operationId: randomUUID(), decision: 'review_reject', note: '   ' }),
    })).status, 400)
    const passRes = await fetch(`${env.origin}/api/tasks/${freshB.id}/transition`, {
      method: 'POST',
      headers: env.headers,
      body: JSON.stringify({ mode: 'decision', expectedVersion: freshB.version, operationId: randomUUID(), decision: 'review_pass', note: '检查通过' }),
    })
    assert.equal(passRes.status, 200)
    assert.equal(env.store.snapshot().tasks.find((t) => t.id === freshB.id)!.status, 'in_acceptance')

    // 未勾完清单验收通过必须勾选 allowIncomplete
    const acceptTask = env.store.snapshot().tasks.find((t) => t.id === freshB.id)!
    assert.equal((await fetch(`${env.origin}/api/tasks/${acceptTask.id}/transition`, {
      method: 'POST',
      headers: env.headers,
      body: JSON.stringify({ mode: 'decision', expectedVersion: acceptTask.version, operationId: randomUUID(), decision: 'acceptance_pass', allowIncomplete: false }),
    })).status, 400)
    assert.equal((await fetch(`${env.origin}/api/tasks/${acceptTask.id}/transition`, {
      method: 'POST',
      headers: env.headers,
      body: JSON.stringify({ mode: 'decision', expectedVersion: acceptTask.version, operationId: randomUUID(), decision: 'acceptance_pass', allowIncomplete: true }),
    })).status, 200)
    assert.equal(env.store.snapshot().tasks.find((t) => t.id === freshB.id)!.status, 'done')

    // 垃圾箱移入与还原（含进行中并发满时自动降级还原至待办）
    const inProg = env.store.snapshot().tasks.find((t) => t.status === 'in_progress')!
    assert.equal((await fetch(`${env.origin}/api/tasks/${inProg.id}/trash`, {
      method: 'POST',
      headers: env.headers,
      body: JSON.stringify({ expectedVersion: inProg.version, operationId: randomUUID() }),
    })).status, 200)
    assert.ok(env.store.snapshot().trashedTasks?.some((t) => t.id === inProg.id))

    // 把进行中占满到 3 个
    await env.store.mutate(undefined, (draft) => {
      const todos = draft.tasks.filter((t) => t.status === 'todo')
      for (const t of todos) {
        if (draft.tasks.filter((x) => x.status === 'in_progress').length >= 3) break
        t.status = 'in_progress'
      }
    })
    const restoreRes = await fetch(`${env.origin}/api/tasks/${inProg.id}/restore`, {
      method: 'POST',
      headers: env.headers,
      body: JSON.stringify({ operationId: randomUUID() }),
    })
    assert.equal(restoreRes.status, 200)
    assert.equal(env.store.snapshot().tasks.find((t) => t.id === inProg.id)!.status, 'todo')

    // 同状态无操作 move 不应空增 board.revision
    const restoredTask = env.store.snapshot().tasks.find((t) => t.id === inProg.id)!
    const revBeforeNoop = env.store.snapshot().revision
    const noopRes = await fetch(`${env.origin}/api/tasks/${restoredTask.id}/transition`, {
      method: 'POST',
      headers: env.headers,
      body: JSON.stringify({ mode: 'move', expectedVersion: restoredTask.version, operationId: randomUUID(), to: restoredTask.status }),
    })
    assert.equal(noopRes.status, 200)
    assert.equal(env.store.snapshot().revision, revBeforeNoop)

    // 非法百分号编码路径返回 400 而非 500
    const malformed = await fetch(`${env.origin}/api/tasks/%E0%A4%A/comments`, {
      method: 'POST',
      headers: env.headers,
      body: JSON.stringify({ expectedVersion: 1, operationId: randomUUID(), text: 'bad' }),
    })
    assert.equal(malformed.status, 400)
    assert.equal((await malformed.json()).error, 'invalid_path')
  } finally {
    await env.close()
  }
})
