import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CodexConnector } from '../server/codex-rpc.ts'
import { SupervisorService } from '../server/supervisor.ts'
import { BoardStore } from '../server/store.ts'
import { createDemoBoard } from '../src/data.ts'
import { REVIEW_COOLDOWN_MS } from '../src/supervisor-types.ts'

async function until(predicate: () => boolean) {
  const deadline = performance.now() + 5000
  while (!predicate()) {
    assert.ok(performance.now() < deadline, '审查调度未在预期时间内完成')
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

async function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const directory = await mkdtemp(join(tmpdir(), 'kanban-review-queue-'))
  await mkdir(join(directory, 'other-project'))
  const board = await BoardStore.open(directory)
  const data = createDemoBoard()
  const project = data.projects[0]
  data.projects = [{ ...project, id: 'queue-a', path: directory }, { ...project, id: 'queue-b', path: join(directory, 'other-project') }]
  data.tasks = Array.from({ length: 3 }, (_, i) => ({
    ...data.tasks[0], id: `KB-00${i + 1}`, title: `排队审查 ${i + 1}`,
    projectId: data.projects[i % 2].id, status: 'in_review' as const,
  }))
  data.nextNumber = 4
  await board.replace(0, data)
  const starts: Array<{ taskId: string; time: number; finish: (failed?: boolean) => void }> = []
  let live = 0
  let maxLive = 0
  let sequence = 0
  const connect: CodexConnector = async (cwd, onMessage) => {
    const threadId = `queue-thread-${++sequence}`
    let reviewer = false
    let active = false
    return {
      request: async (method, params) => {
        if (method === 'thread/start') {
          reviewer = String(params.developerInstructions).includes('代码审查 Agent')
          return { thread: { id: threadId }, cwd, model: 'gpt-test-model', approvalPolicy: 'never', approvalsReviewer: 'user', sandbox: { type: 'readOnly', networkAccess: false } }
        }
        if (method === 'turn/start') {
          const turnId = `turn-${threadId}`
          const finish = (failed = false) => {
            const reply = reviewer ? { verdict: 'pass', summary: '仅静态审查', findings: [] } : { reply: '已收到审查结果', actions: [], proposals: [] }
            onMessage({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', text: JSON.stringify(reply) } } })
            onMessage({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: failed ? 'failed' : 'completed', error: failed ? { message: '模拟审查失败' } : undefined } } })
          }
          if (reviewer) {
            active = true
            maxLive = Math.max(maxLive, ++live)
            const prompt = String((params.input as Array<{ text: string }>)[0].text)
            starts.push({ taskId: /待审查任务：(KB-\d+)/.exec(prompt)![1], time: Date.now(), finish })
          } else queueMicrotask(() => finish())
          return { turn: { id: turnId } }
        }
        throw new Error(`Unexpected method: ${method}`)
      },
      respond: () => {}, reject: () => {}, close: async () => { if (active) { active = false; live-- } },
    }
  }
  let supervisor = await SupervisorService.open(directory, board, { connect })
  t.after(async () => {
    await supervisor.close()
    await board.close()
    await rm(directory, { recursive: true, force: true })
  })
  return {
    directory, board, starts, maxLive: () => maxLive,
    get supervisor() { return supervisor },
    reopen: async (crashState?: string) => {
      await supervisor.close()
      if (crashState) await writeFile(join(directory, 'supervisor', 'state.json'), crashState)
      supervisor = await SupervisorService.open(directory, board, { connect })
    },
  }
}

test('不同项目人工和自动送审共用一个名额，按顺序排队，成功与失败后均严格间隔三分钟', async (t) => {
  const env = await setup(t)
  assert.equal(REVIEW_COOLDOWN_MS, 180_000)
  await env.supervisor.updateConfig({ autoReviewOnInReview: true })
  await env.supervisor.startCodeReview('KB-001')
  await until(() => env.starts.length === 1)
  env.supervisor.maybeAutoStartReview('KB-002')
  await until(() => env.supervisor.listReviews('KB-002').length === 1)
  await env.supervisor.startCodeReview('KB-003')
  await assert.rejects(env.supervisor.startCodeReview('KB-002'), /已有排队或正在进行/)
  assert.equal(env.starts.length, 1)
  assert.equal(env.supervisor.listReviews('KB-002')[0].status, 'queued')
  env.starts[0].finish()
  await env.supervisor.waitIdle()
  const finishedAt = Date.now()
  t.mock.timers.tick(179_999)
  assert.equal(env.starts.length, 1)
  t.mock.timers.tick(1)
  await until(() => env.starts.length === 2)
  assert.equal(env.starts[1].taskId, 'KB-002')
  assert.equal(env.starts[1].time - finishedAt, REVIEW_COOLDOWN_MS)
  env.starts[1].finish(true)
  await env.supervisor.waitIdle()
  assert.equal(env.supervisor.listReviews('KB-002')[0].status, 'failed')
  t.mock.timers.tick(179_999)
  assert.equal(env.starts.length, 2)
  t.mock.timers.tick(1)
  await until(() => env.starts.length === 3)
  assert.equal(env.starts[2].taskId, 'KB-003')
  env.starts[2].finish()
  await env.supervisor.waitIdle()
  assert.equal(env.maxLive(), 1)
})

test('冷却期间重启保留排队和剩余间隔，新送审不能插队或绕过冷却', async (t) => {
  const env = await setup(t)
  await env.supervisor.startCodeReview('KB-001')
  await until(() => env.starts.length === 1)
  await env.supervisor.startCodeReview('KB-002')
  env.starts[0].finish()
  await env.supervisor.waitIdle()
  const disk = JSON.parse(await readFile(join(env.directory, 'supervisor', 'state.json'), 'utf8'))
  assert.equal(disk.reviewReadyAt, Date.now() + REVIEW_COOLDOWN_MS)
  t.mock.timers.tick(60_000)
  env.supervisor.prepareRestart()
  env.supervisor.cancelRestart()
  await env.reopen()
  assert.equal(env.supervisor.listReviews('KB-002')[0].status, 'queued')
  await env.supervisor.startCodeReview('KB-003')
  t.mock.timers.tick(119_999)
  assert.equal(env.starts.length, 1)
  t.mock.timers.tick(1)
  await until(() => env.starts.length === 2)
  assert.equal(env.starts[1].taskId, 'KB-002')
  env.starts[1].finish()
  await env.supervisor.waitIdle()
})

test('空闲时跨项目同时送审也只启动一轮，其余严格排队', async (t) => {
  const env = await setup(t)
  await Promise.all(['KB-001', 'KB-002', 'KB-003'].map((id) => env.supervisor.startCodeReview(id)))
  await until(() => env.starts.length === 1)
  const order = env.supervisor.snapshot().reviews.slice().reverse().map((review) => review.taskId)
  for (let i = 0; i < 3; i++) {
    assert.equal(env.starts.length, i + 1)
    assert.equal(env.starts[i].taskId, order[i])
    env.starts[i].finish()
    await env.supervisor.waitIdle()
    if (i < 2) {
      t.mock.timers.tick(REVIEW_COOLDOWN_MS)
      await until(() => env.starts.length === i + 2)
    }
  }
  assert.equal(env.maxLive(), 1)
})

test('运行中断后重启不重发原审查，排队任务等待冷却且变更任务不自动启动', async (t) => {
  const env = await setup(t)
  await env.supervisor.startCodeReview('KB-001')
  await until(() => env.starts.length === 1)
  await env.supervisor.startCodeReview('KB-002')
  const crashState = await readFile(join(env.directory, 'supervisor', 'state.json'), 'utf8')
  await env.reopen(crashState)
  assert.equal(env.supervisor.listReviews('KB-001')[0].status, 'failed')
  await env.board.mutate(undefined, (draft) => { draft.tasks[1].description += '修改需求' })
  t.mock.timers.tick(REVIEW_COOLDOWN_MS)
  await until(() => env.supervisor.listReviews('KB-002')[0].status === 'failed')
  await env.supervisor.waitIdle()
  assert.match(env.supervisor.listReviews('KB-002')[0].error!, /排队期间任务或项目已变化/)
  assert.equal(env.starts.length, 1)
  assert.equal(env.maxLive(), 1)
})

test('主管配置将审查间隔与执行间隔调为 0 秒后，排队中的审查与执行任务立即派发且重启保留设置', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const directory = await mkdtemp(join(tmpdir(), 'kanban-dynamic-cooldown-'))
  const projA = join(directory, 'proj-a')
  const projB = join(directory, 'proj-b')
  const projC = join(directory, 'proj-c')
  await Promise.all([mkdir(projA), mkdir(projB), mkdir(projC)])
  const board = await BoardStore.open(directory)
  const data = createDemoBoard()
  const baseProj = data.projects[0]
  data.projects = [
    { ...baseProj, id: 'proj-a', path: projA },
    { ...baseProj, id: 'proj-b', path: projB },
    { ...baseProj, id: 'proj-c', path: projC },
  ]
  const baseTask = data.tasks[0]
  data.tasks = [
    { ...baseTask, id: 'KB-001', title: '执行一', projectId: 'proj-a', status: 'todo' },
    { ...baseTask, id: 'KB-002', title: '执行二', projectId: 'proj-b', status: 'todo' },
    { ...baseTask, id: 'KB-003', title: '执行三', projectId: 'proj-c', status: 'todo' },
    { ...baseTask, id: 'KB-004', title: '审查一', projectId: 'proj-a', status: 'in_review' },
    { ...baseTask, id: 'KB-005', title: '审查二', projectId: 'proj-b', status: 'in_review' },
  ]
  data.nextNumber = 6
  await board.replace(0, data)

  const { randomUUID } = await import('node:crypto')
  const { CodexService } = await import('../server/codex.ts')
  const workerStarts: string[] = []
  const reviewStarts: Array<{ taskId: string; finish: () => void }> = []
  let seq = 0
  const connect: CodexConnector = async (cwd, onMessage) => {
    const threadId = `dyn-thread-${++seq}`
    let reviewer = false
    return {
      request: async (method, params) => {
        if (method === 'thread/start') {
          reviewer = String(params.developerInstructions ?? '').includes('代码审查 Agent')
          return { thread: { id: threadId }, cwd, model: 'gpt-test-model', approvalPolicy: 'never', approvalsReviewer: 'user', sandbox: { type: 'readOnly', networkAccess: false } }
        }
        if (method === 'turn/start') {
          const turnId = `turn-${threadId}`
          const prompt = String((params.input as Array<{ text: string }>)[0].text)
          if (reviewer) {
            reviewStarts.push({
              taskId: /待审查任务：(KB-\d+)/.exec(prompt)![1],
              finish: () => {
                onMessage({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', text: JSON.stringify({ verdict: 'pass', summary: '通过', findings: [] }) } } })
                onMessage({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
              },
            })
          } else {
            const match = /Kanban 任务 (KB-\d+)/.exec(prompt)
            if (match) workerStarts.push(match[1])
            else queueMicrotask(() => {
              onMessage({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', text: JSON.stringify({ reply: '收到审查', actions: [], proposals: [] }) } } })
              onMessage({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
            })
          }
          return { turn: { id: turnId } }
        }
        throw new Error(`Unexpected method: ${method}`)
      },
      respond: () => {}, reject: () => {}, close: async () => {},
    }
  }

  let codex = await CodexService.open(directory, board, connect)
  let supervisor = await SupervisorService.open(directory, board, { codex, connect })
  t.after(async () => {
    await supervisor.close()
    await codex.close()
    await board.close()
    await rm(directory, { recursive: true, force: true })
  })

  const startWorker = (taskId: string) => codex.start(taskId, {
    operationId: randomUUID(),
    expectedVersion: board.snapshot().tasks.find((item) => item.id === taskId)!.version!,
    model: 'gpt-test-model',
    permission: 'read-only',
    approval: 'never',
    fullAccessConfirmed: false,
  })

  // 启动前两个执行任务占满连续启动窗口，第 3 个任务进入 180 秒启动间隔排队
  await startWorker('KB-001')
  await until(() => !!codex.list('KB-001')[0]?.turnId)
  await startWorker('KB-002')
  await until(() => !!codex.list('KB-002')[0]?.turnId)
  assert.equal(workerStarts.length, 2)
  const thirdRun = await startWorker('KB-003')
  assert.equal(thirdRun.status, 'queued')
  assert.equal(workerStarts.length, 2)

  // 完成第一轮代码审查后，第二轮进入 180 秒审查冷却排队
  await supervisor.startCodeReview('KB-004')
  await until(() => reviewStarts.length === 1)
  await supervisor.startCodeReview('KB-005')
  reviewStarts[0].finish()
  await supervisor.waitIdle()
  assert.equal(supervisor.listReviews('KB-005')[0].status, 'queued')
  assert.equal(reviewStarts.length, 1)

  // 在主管配置中将启动间隔、满载冷却与审查间隔均设为 0 秒，无需 tick 立即派发
  const updated = await supervisor.updateConfig({
    executionStartIntervalSeconds: 0,
    executionCooldownSeconds: 0,
    reviewCooldownSeconds: 0,
  })
  assert.equal(updated.config.executionStartIntervalSeconds, 0)
  assert.equal(updated.config.executionCooldownSeconds, 0)
  assert.equal(updated.config.reviewCooldownSeconds, 0)
  assert.equal(codex.queueSnapshot().cooldownMs, 0)

  await until(() => workerStarts.length === 3 && reviewStarts.length === 2)
  await until(() => !!codex.list('KB-003')[0]?.turnId)
  assert.equal(workerStarts[2], 'KB-003')
  assert.equal(reviewStarts[1].taskId, 'KB-005')
  reviewStarts[1].finish()
  await supervisor.waitIdle()

  // 重启后持久化的 0 秒配置自动同步至 CodexService 与 SupervisorService
  await supervisor.close()
  await codex.close()
  codex = await CodexService.open(directory, board, connect)
  supervisor = await SupervisorService.open(directory, board, { codex, connect })
  assert.equal(codex.queueSnapshot().cooldownMs, 0)
  assert.equal(supervisor.snapshot().config.reviewCooldownSeconds, 0)
})
