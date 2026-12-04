import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { CodexService } from '../server/codex.ts'
import type { CodexConnector } from '../server/codex-rpc.ts'
import { BoardStore } from '../server/store.ts'
import { createDemoBoard, EXECUTION_COOLDOWN_MS, EXECUTION_START_INTERVAL_MS } from '../src/data.ts'

async function until(predicate: () => boolean) {
  const deadline = performance.now() + 5000
  while (!predicate()) {
    assert.ok(performance.now() < deadline, '执行调度未在预期时间内完成')
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

async function setup(t: TestContext, options: { blockSecond?: boolean; failSecond?: boolean } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const directory = await mkdtemp(join(tmpdir(), 'kanban-execution-queue-'))
  await mkdir(join(directory, 'other'))
  const board = await BoardStore.open(directory)
  const data = createDemoBoard()
  data.projects = [{ ...data.projects[0], id: 'a', path: directory }, { ...data.projects[0], id: 'b', path: join(directory, 'other') }]
  data.tasks = Array.from({ length: 6 }, (_, i) => ({
    ...structuredClone(data.tasks[0]), id: `KB-00${i + 1}`, projectId: i < 3 ? 'a' : 'b', status: 'todo' as const,
  }))
  data.nextNumber = 7
  await board.replace(0, data)
  const starts: Array<{ taskId: string; time: number; finish: () => void; disconnect: () => void }> = []
  let sequence = 0
  let releaseSecond = () => {}
  const secondReady = new Promise<void>((resolve) => { releaseSecond = resolve })
  const connect: CodexConnector = async (cwd, onMessage, onFailure) => {
    const number = ++sequence
    const threadId = `thread-${number}`
    return {
      request: async (method, params) => {
        if (method === 'thread/start') {
          if (number === 2 && options.blockSecond) await secondReady
          return { thread: { id: threadId }, cwd, model: 'test-model', approvalPolicy: 'never', approvalsReviewer: 'user', sandbox: { type: number === 2 && options.failSecond ? 'dangerFullAccess' : 'readOnly', networkAccess: false } }
        }
        if (method === 'turn/start') {
          const turnId = `turn-${number}`
          const taskId = /Kanban 任务 (KB-\d+)/.exec(String((params.input as Array<{ text: string }>)[0].text))![1]
          starts.push({ taskId, time: Date.now(), finish: () => onMessage({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } }), disconnect: () => onFailure(new Error('模拟执行断连')) })
          return { turn: { id: turnId } }
        }
        if (method === 'thread/read') return { thread: { id: params.threadId, turns: [{ id: `turn-${String(params.threadId).split('-')[1]}`, status: 'completed', items: [] }] } }
        throw new Error(`Unexpected method: ${method}`)
      },
      respond: () => {}, reject: () => {}, close: async () => {},
    }
  }
  const service = await CodexService.open(directory, board, connect)
  t.after(async () => {
    releaseSecond()
    await service.close()
    await board.close()
    await rm(directory, { recursive: true, force: true })
  })
  const id = (n: number) => `KB-00${n}`
  const start = (n: number) => service.start(id(n), {
    operationId: randomUUID(), expectedVersion: board.snapshot().tasks.find((task) => task.id === id(n))!.version!, model: 'test-model',
    permission: 'read-only', approval: 'never', fullAccessConfirmed: false,
  })
  const running = (n: number) => until(() => !!service.list(id(n))[0]?.turnId)
  const finish = async (n: number) => {
    starts.find((entry) => entry.taskId === id(n))!.finish()
    await until(() => service.list(id(n))[0]?.status === 'completed')
  }
  const exit = (n: number) => board.mutate(undefined, (draft) => { draft.tasks.find((task) => task.id === id(n))!.status = 'in_review' })
  const fill = async () => {
    await start(1); await running(1)
    await start(2); await running(2)
    await start(3)
    t.mock.timers.tick(EXECUTION_START_INTERVAL_MS)
    await running(3)
  }
  return { board, service, starts, start, running, finish, exit, fill, releaseSecond }
}

test('同项目前两个任务可立即并行，第三个从第二个启动起等待 3 分钟，其他项目共用上限', async (t) => {
  assert.equal(EXECUTION_START_INTERVAL_MS, 180_000)
  assert.equal(EXECUTION_COOLDOWN_MS, 300_000)
  const f = await setup(t)
  await Promise.all([f.start(1), f.start(2)])
  await Promise.all([f.running(1), f.running(2)])
  assert.equal(f.service.queueSnapshot().activeRunCount, 2)
  const third = await f.start(3)
  assert.equal(third.status, 'queued')
  assert.equal(third.earliestStartAt, f.starts[1].time + EXECUTION_START_INTERVAL_MS)
  assert.equal(f.service.queueSnapshot().nextReadyAt, third.earliestStartAt)
  t.mock.timers.tick(179_999)
  assert.equal(f.starts.length, 2)
  t.mock.timers.tick(1)
  await f.running(3)
  assert.equal(f.starts[2].time - f.starts[1].time, EXECUTION_START_INTERVAL_MS)
  assert.equal(f.service.queueSnapshot().activeRunCount, 3)
  assert.equal((await f.start(4)).status, 'queued')
  t.mock.timers.tick(600_000)
  assert.equal(f.starts.length, 3)
})

test('满载时执行结束不计时，退出进行中后满 5 分钟按队列补位，跨项目不能插队', async (t) => {
  const f = await setup(t)
  await f.fill()
  await f.start(4)
  await f.start(5)
  await f.finish(1)
  t.mock.timers.tick(600_000)
  assert.equal(f.service.list('KB-004')[0].status, 'queued')
  await f.exit(1)
  const readyAt = Date.now() + EXECUTION_COOLDOWN_MS
  assert.equal(f.service.list('KB-004')[0].earliestStartAt, readyAt)
  const late = await f.start(6)
  assert.equal(late.status, 'queued')
  assert.equal(late.queuePosition, 3)
  t.mock.timers.tick(299_999)
  assert.equal(f.starts.length, 3)
  t.mock.timers.tick(1)
  await f.running(4)
  assert.equal(f.starts[3].taskId, 'KB-004')
  assert.equal(f.starts[3].time, readyAt)
  assert.equal(f.service.list('KB-005')[0].status, 'queued')
  assert.equal(f.service.list('KB-006')[0].status, 'queued')
})

test('未满载时退出不触发 5 分钟冷却，后续任务仍按第二个启动的 3 分钟间隔执行', async (t) => {
  const f = await setup(t)
  await f.start(1); await f.running(1)
  await f.start(2); await f.running(2)
  const readyAt = f.starts[1].time + EXECUTION_START_INTERVAL_MS
  await f.finish(1)
  await f.exit(1)
  assert.equal(f.service.queueSnapshot().coolingSlots.length, 0)
  assert.equal((await f.start(3)).earliestStartAt, readyAt)
  t.mock.timers.tick(180_000)
  await f.running(3)
  assert.equal(f.starts[2].time, readyAt)
})

test('满载后多个任务退出分别冷却，补位任务之间仍满足 3 分钟启动间隔', async (t) => {
  const f = await setup(t)
  await f.fill()
  await f.start(4)
  await f.start(5)
  await f.finish(1); await f.exit(1)
  const firstReadyAt = Date.now() + EXECUTION_COOLDOWN_MS
  t.mock.timers.tick(60_000)
  await f.finish(2); await f.exit(2)
  assert.equal(f.service.queueSnapshot().coolingSlots.length, 2)
  t.mock.timers.tick(240_000)
  await f.running(4)
  assert.equal(f.starts[3].time, firstReadyAt)
  assert.equal(f.service.list('KB-005')[0].earliestStartAt, firstReadyAt + EXECUTION_START_INTERVAL_MS)
  t.mock.timers.tick(179_999)
  assert.equal(f.starts.length, 4)
  t.mock.timers.tick(1)
  await f.running(5)
  assert.equal(f.starts[4].time - f.starts[3].time, EXECUTION_START_INTERVAL_MS)
})

test('第二个任务尚未发送执行消息时不提前计时，发送后第三个才开始等待 3 分钟', async (t) => {
  const f = await setup(t, { blockSecond: true })
  await f.start(1); await f.running(1)
  await f.start(2)
  assert.equal((await f.start(3)).status, 'queued')
  t.mock.timers.tick(600_000)
  assert.equal(f.starts.length, 1)
  f.releaseSecond()
  await f.running(2)
  t.mock.timers.tick(179_999)
  assert.equal(f.starts.length, 2)
  t.mock.timers.tick(1)
  await f.running(3)
  assert.equal(f.starts[2].time - f.starts[1].time, EXECUTION_START_INTERVAL_MS)
})

test('第二个任务发送前失败不会产生启动间隔或阻塞后续排队', async (t) => {
  const f = await setup(t, { blockSecond: true, failSecond: true })
  await f.start(1); await f.running(1)
  await f.start(2)
  await f.start(3)
  f.releaseSecond()
  await until(() => f.service.list('KB-002')[0]?.status === 'failed')
  await f.running(3)
  assert.deepEqual(f.starts.map((entry) => entry.taskId), ['KB-001', 'KB-003'])
  assert.equal(f.service.queueSnapshot().coolingSlots.length, 0)
  assert.equal(f.starts[1].time, f.starts[0].time)
})

for (const syncHistory of [false, true]) {
  test(`卡片先退出进行中，随后${syncHistory ? '同步历史确认结束' : '执行结束'}仍能唤醒冷却队列`, async (t) => {
    const f = await setup(t)
    await f.fill()
    await f.start(4)
    await f.exit(1)
    t.mock.timers.tick(EXECUTION_COOLDOWN_MS)
    assert.equal(f.service.list('KB-004')[0].status, 'queued')
    if (syncHistory) {
      f.starts[0].disconnect()
      await until(() => f.service.list('KB-001')[0].status === 'disconnected')
      await f.service.refresh(f.service.list('KB-001')[0].id)
    } else await f.finish(1)
    await f.running(4)
    assert.equal(f.starts[3].taskId, 'KB-004')
  })
}
