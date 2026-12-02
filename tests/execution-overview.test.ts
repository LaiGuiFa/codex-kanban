import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { selectExecutionRun, summarizeExecution, matchesAttention } from '../src/execution-overview.ts'
import { createDemoBoard } from '../src/data.ts'
import type { CodexRun, CodexRunStatus } from '../src/codex-types.ts'
import type { CodexService } from '../server/codex.ts'
import { BoardStore } from '../server/store.ts'
import { createBoardServer } from '../server/http.ts'

const run = (status: CodexRunStatus, time = 1): CodexRun => ({
  id: `${status}-${time}`, taskId: 'KB-001', projectId: 'demo', taskVersion: 1, title: '秘密标题', cwd: 'E:\\private',
  createdAt: time, updatedAt: time, status, requested: { model: 'default', permission: 'read-only', approval: 'never' },
  prompt: 'secret prompt', output: 'secret output', error: 'secret command', events: [], truncated: false, pendingApprovals: [],
})

test('摘要按待审批、活动和最新创建记录排序，历史迟到更新不盖过新轮次', () => {
  assert.equal(selectExecutionRun([]), undefined)
  assert.equal(selectExecutionRun([run('completed', 10), run('running', 1)])?.status, 'running')
  assert.equal(selectExecutionRun([run('running', 10), run('waiting_approval', 1)])?.status, 'waiting_approval')
  assert.equal(selectExecutionRun([{ ...run('failed'), updatedAt: 1000 }, run('completed', 2)])?.createdAt, 2)
  assert.equal(selectExecutionRun([run('completed', 10), run('disconnected')])?.status, 'disconnected')
})

test('所有状态仅投影白名单数据，不泄漏正文、路径或错误详情', () => {
  for (const status of ['queued', 'starting', 'running', 'waiting_approval', 'completed', 'failed', 'interrupted', 'disconnected'] as const) {
    const summary = summarizeExecution(run(status))
    assert.equal(summary.status, status)
    assert.doesNotMatch(JSON.stringify(summary), /secret|秘密|private/)
  }
  const task = createDemoBoard().tasks[0]
  assert.equal(matchesAttention(task, summarizeExecution(run('waiting_approval')), 'approval'), true)
  assert.equal(matchesAttention(task, summarizeExecution(run('disconnected')), 'sync'), true)
  assert.equal(matchesAttention(task, undefined, 'failed'), false)
  assert.equal(matchesAttention({ ...task, status: 'in_acceptance' }, undefined, 'acceptance'), true)
})

test('批量摘要沿用网页认证、CSRF与凭证撤销，无逐卡历史读取', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-summaries-'))
  const store = await BoardStore.open(directory)
  let calls = 0
  const codex = { summaries: () => { calls++; return [summarizeExecution(run('running'))] } } as unknown as CodexService
  const server = createBoardServer(store, undefined, { uiKey: 'summary-test-key', codex })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  try {
    assert.equal((await fetch(`${origin}/api/codex/summaries`)).status, 401)
    const paired = await fetch(`${origin}/api/pairing`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ key: 'summary-test-key' }) })
    const { csrf } = await paired.json() as { csrf: string }
    const cookie = paired.headers.get('set-cookie')!.split(';')[0]
    assert.equal((await fetch(`${origin}/api/codex/summaries`, { headers: { Cookie: cookie } })).status, 403)
    const headers = { Cookie: cookie, 'X-Kanban-CSRF': csrf, Origin: origin, 'Content-Type': 'application/json' }
    const result = await fetch(`${origin}/api/codex/summaries`, { headers })
    assert.equal(result.status, 200)
    assert.equal((await result.json() as { summaries: unknown[] }).summaries.length, 1)
    assert.equal(calls, 1)
    const browsers = await (await fetch(`${origin}/api/browsers`, { headers })).json() as { browsers: { id: string }[] }
    const revoked = await fetch(`${origin}/api/browsers/${browsers.browsers[0].id}`, { method: 'DELETE', headers })
    assert.equal(revoked.status, 200)
    assert.equal((await fetch(`${origin}/api/codex/summaries`, { headers })).status, 401)
    assert.equal(calls, 1)
  } finally {
    server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done()))
    await store.close(); await rm(directory, { recursive: true })
  }
})
