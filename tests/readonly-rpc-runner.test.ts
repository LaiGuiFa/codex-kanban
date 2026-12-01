import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CodexConnector, RpcMessage } from '../server/codex-rpc.ts'
import { ReadOnlyRpcRunner, ReadOnlyTurnError } from '../server/supervisor/rpc-runner.ts'
import { SupervisorService } from '../server/supervisor.ts'
import { BoardStore } from '../server/store.ts'
import { createDemoBoard } from '../src/data.ts'

function controlledCodex() {
  let emit!: (message: RpcMessage) => void
  let fail!: (error: Error) => void
  let markStarted!: () => void
  let closed = 0
  const started = new Promise<void>((resolve) => { markStarted = resolve })
  const connect: CodexConnector = async (cwd, onMessage, onFailure) => {
    emit = onMessage
    fail = onFailure
    return {
      request: async (method) => {
        if (method === 'thread/start') return {
          thread: { id: 'review-thread' }, cwd, model: 'gpt-test-model',
          approvalPolicy: 'never', approvalsReviewer: 'user', sandbox: { type: 'readOnly', networkAccess: false },
        }
        if (method === 'turn/start') { markStarted(); return { turn: { id: 'review-turn' } } }
        throw new Error(`Unexpected method: ${method}`)
      },
      respond: () => {}, reject: () => {}, close: async () => { closed++ },
    }
  }
  const event = (method: string, params: Record<string, unknown> = {}) => emit({
    method, params: { threadId: 'review-thread', turnId: 'review-turn', ...params },
  })
  return { connect, started, event, fail: (error: Error) => fail(error), closed: () => closed }
}

async function startRunner(t: TestContext, resetTimeoutOnActivity = true) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const mock = controlledCodex()
  const runner = new ReadOnlyRpcRunner(mock.connect, 300_000)
  const result = runner.runTurn({
    cwd: process.cwd(), model: 'default', allowFallbackToNewThread: false,
    resetTimeoutOnActivity, developerInstructions: '', prompt: '只读审查', isClosing: () => false,
  })
  // 提前接住拒绝，使用虚拟时钟验证长耗时审查，无需真实等待五分钟。
  const outcome = result.then((value) => ({ value, error: undefined }), (error: unknown) => ({ value: undefined, error }))
  await mock.started
  await Promise.resolve()
  return { mock, runner, outcome }
}

test('审查有本轮推理和工具活动时，超过五分钟仍可正常完成', async (t) => {
  const { mock, outcome } = await startRunner(t)
  t.mock.timers.tick(240_000)
  mock.event('item/reasoning/summaryTextDelta', { delta: '继续核对调用关系' })
  t.mock.timers.tick(240_000)
  mock.event('item/completed', { item: { type: 'commandExecution', command: 'git diff --stat' } })
  t.mock.timers.tick(240_000)
  mock.event('item/completed', { item: { type: 'agentMessage', text: '完整结论' } })
  mock.event('turn/completed', { turn: { id: 'review-turn', status: 'completed' } })
  const result = await outcome
  assert.equal(result.error, undefined)
  assert.equal(result.value?.output, '完整结论')
  assert.deepEqual(result.value?.observedCommands, ['git diff --stat'])
  assert.equal(mock.closed(), 1)
})

test('审查停止活动五分钟后超时，并保留会话、实际模型、已有输出和命令', async (t) => {
  const { mock, outcome } = await startRunner(t)
  t.mock.timers.tick(240_000)
  mock.event('item/completed', { item: { type: 'agentMessage', text: '已检查部分代码' } })
  mock.event('item/completed', { item: { type: 'commandExecution', command: 'git status --short' } })
  t.mock.timers.tick(299_999)
  assert.equal(mock.closed(), 0)
  t.mock.timers.tick(1)
  const { error } = await outcome
  assert.ok(error instanceof ReadOnlyTurnError)
  assert.match(error.message, /长时间未收到本轮活动/)
  assert.deepEqual(error.partialResult, {
    threadId: 'review-thread', effectiveModel: 'gpt-test-model',
    output: '已检查部分代码', observedCommands: ['git status --short'],
  })
  assert.equal(mock.closed(), 1)
})

test('其他会话、旧轮次及没有轮次标识的通知不能延长审查超时', async (t) => {
  const { mock, outcome } = await startRunner(t)
  t.mock.timers.tick(240_000)
  mock.event('item/completed', { threadId: 'other-thread', item: { type: 'agentMessage', text: '无关输出' } })
  mock.event('turn/started', { turnId: 'old-turn' })
  mock.event('item/reasoning/summaryTextDelta', { turnId: 'old-turn', delta: '旧轮次' })
  mock.event('thread/status/changed', { turnId: undefined })
  t.mock.timers.tick(60_000)
  const { error } = await outcome
  assert.ok(error instanceof ReadOnlyTurnError)
  assert.equal(error.partialResult.output, '')
})

test('主管未开启活动续期时，保持原有整轮五分钟超时', async (t) => {
  const { mock, outcome } = await startRunner(t, false)
  t.mock.timers.tick(240_000)
  mock.event('item/reasoning/summaryTextDelta', { delta: '仍在工作' })
  t.mock.timers.tick(60_000)
  const { error } = await outcome
  assert.ok(error instanceof ReadOnlyTurnError)
  assert.equal(error.message, '只读会话等待响应超时。')
})

test('关闭时立即取消持续活动的审查并释放连接', async (t) => {
  const { mock, runner, outcome } = await startRunner(t)
  mock.event('item/reasoning/summaryTextDelta', { delta: '核对中' })
  await runner.abortAll()
  const { error } = await outcome
  assert.ok(error instanceof ReadOnlyTurnError)
  assert.match(error.message, /已取消本轮只读会话/)
  assert.ok(mock.closed() > 0)
})

test('审查连接失败后，诊断信息写入台账和失败报告且不推进卡片', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-review-failure-'))
  const board = await BoardStore.open(directory)
  const mock = controlledCodex()
  let supervisor: SupervisorService | undefined
  try {
    const data = createDemoBoard()
    data.projects = [{ ...data.projects[0], path: directory }]
    data.tasks = [{ ...data.tasks[0], projectId: data.projects[0].id, status: 'in_review' }]
    await board.replace(0, data)
    supervisor = await SupervisorService.open(directory, board, { connect: mock.connect })
    await supervisor.startCodeReview(data.tasks[0].id)
    await mock.started
    mock.event('item/completed', { item: { type: 'agentMessage', text: '已完成部分只读检查' } })
    mock.event('item/completed', { item: { type: 'commandExecution', command: 'git diff --stat' } })
    mock.fail(new Error('模拟连接中断'))
    await supervisor.waitIdle()
    const review = supervisor.listReviews(data.tasks[0].id)[0]!
    assert.equal(review.status, 'failed')
    assert.equal(review.threadId, 'review-thread')
    assert.equal(review.effectiveModel, 'gpt-test-model')
    assert.equal(review.output, '已完成部分只读检查')
    assert.deepEqual(review.observedCommands, ['git diff --stat'])
    const markdown = await readFile(review.reportPath!, 'utf8')
    assert.match(markdown, /审查失败，不能视为通过/)
    assert.match(markdown, /会话：review-thread/)
    assert.match(markdown, /模型：gpt-test-model/)
    assert.match(markdown, /git diff --stat/)
    const disk = JSON.parse(await readFile(join(directory, 'supervisor', 'state.json'), 'utf8'))
    assert.equal(disk.reviews[0].output, review.output)
    assert.equal(board.snapshot().tasks[0].status, 'in_review')
  } finally {
    await supervisor?.close()
    await board.close()
    await rm(directory, { recursive: true, force: true })
  }
})
