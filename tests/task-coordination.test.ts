import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { BoardStore } from '../server/store.ts'
import { CodexService } from '../server/codex.ts'
import type { CodexConnector } from '../server/codex-rpc.ts'
import { handleUpdateCoordination } from '../server/task-routes.ts'
import { createDemoBoard, validateBoard, type Task } from '../src/data.ts'
import { coordinationContext, formatCoordinationContext, withCoordinationContext, validCoordination, type TaskCoordination } from '../src/task-coordination.ts'

const decision = (conclusion = '门诊号优先') => ({ id: 'C4', topic: '双号码规则', conclusion, status: 'confirmed' as const })
const stepBlocker = { id: 'C3', kind: 'decision' as const, scope: 'step' as const, affectedWork: '后续结果编辑', reason: '默认项规则尚待选择', owner: '业务负责人', resolution: '确认空结果的显示规则', status: 'open' as const }
const demo = () => {
  const board = createDemoBoard()
  board.projects = [board.projects[0]]
  board.tasks = [1, 2, 3].map((n) => ({ ...structuredClone(board.tasks[0]), id: `KB-00${n}`, projectId: board.projects[0].id, status: 'todo' as const, activity: [] }))
  board.nextNumber = 4
  return board
}

test('交接与验收分开，局部阻塞不会阻塞整卡；撤销交接、整卡阻塞及前置删除会恢复等待', () => {
  const board = demo()
  const [base, ui] = board.tasks
  base.coordination = { handoff: { ready: true, summary: '业务查询接口已交付' }, blockers: [stepBlocker] }
  ui.coordination = { dependencies: [{ taskId: base.id, readyWhen: 'handoff', requirement: '可调用查询接口' }], blockers: [stepBlocker] }
  assert.deepEqual(coordinationContext(ui, board).startBlockers, [])
  ui.coordination.dependencies![0].readyWhen = 'done'
  assert.match(coordinationContext(ui, board).startBlockers[0], /人工验收/)
  base.status = 'done'
  assert.deepEqual(coordinationContext(ui, board).startBlockers, [])
  base.coordination.blockers![0] = { ...stepBlocker, scope: 'task' }
  assert.match(coordinationContext(ui, board).startBlockers[0], /整卡阻塞/)
  base.coordination.blockers = []
  base.status = 'todo'
  ui.coordination.dependencies![0].readyWhen = 'handoff'
  base.coordination.handoff!.ready = false
  assert.equal(coordinationContext(ui, board).dependencies[0].satisfied, false)
  board.tasks.shift()
  assert.match(coordinationContext(ui, board).startBlockers[0], /不存在/)
})

test('同组及传递前置链共享一份决定，更新、撤销和冲突均可见且不跨项目扩散', () => {
  const board = demo()
  const [a, b, c] = board.tasks
  a.coordination = { group: '质控迁移', decisions: [decision()] }
  b.coordination = { dependencies: [{ taskId: a.id, readyWhen: 'handoff', requirement: '基础层' }] }
  c.coordination = { dependencies: [{ taskId: b.id, readyWhen: 'handoff', requirement: '界面' }] }
  assert.equal(coordinationContext(c, board).decisions[0].sourceTaskId, a.id)
  a.coordination.decisions![0].conclusion = '仅传 vtPatno，门诊号优先'
  assert.match(formatCoordinationContext(c, board), /仅传 vtPatno/)
  a.coordination.decisions![0].status = 'withdrawn'
  assert.match(formatCoordinationContext(c, board), /已撤销，不得沿用/)
  a.coordination.decisions![0] = decision()
  b.coordination = { group: '质控迁移', decisions: [decision('住院号优先')] }
  assert.deepEqual(coordinationContext(a, board).conflicts, ['双号码规则'])
  assert.match(coordinationContext(a, board).startBlockers[0], /存在冲突/)
  b.projectId = 'other-project'
  assert.deepEqual(coordinationContext(a, board).conflicts, [])
  board.tasks = [b, c]
  board.trashedTasks = [{ ...a, trashedAt: Date.now() }]
  c.coordination = { group: '质控迁移' }
  assert.equal(coordinationContext(c, board).decisions.length, 0)
  assert.match(coordinationContext(c, board).warnings[0], /不再自动沿用/)
})

test('台账兼容旧数据并拒绝自依赖、重复、跨项目、环和不完整阻塞', () => {
  assert.doesNotThrow(() => validateBoard(demo()))
  for (const kind of ['self', 'duplicate', 'cycle', 'cross-project'] as const) {
    const board = demo()
    const [a, b] = board.tasks
    const dep = { taskId: kind === 'self' ? a.id : b.id, readyWhen: 'handoff' as const, requirement: '接口' }
    a.coordination = { dependencies: kind === 'duplicate' ? [dep, dep] : [dep] }
    if (kind === 'cycle') b.coordination = { dependencies: [{ ...dep, taskId: a.id }] }
    if (kind === 'cross-project') { board.projects.push({ ...board.projects[0], id: 'other' }); b.projectId = 'other' }
    assert.throws(() => validateBoard(board), Error, kind)
  }
  assert.equal(validCoordination({ blockers: [{ ...stepBlocker, resolution: '' }] }), false)
  assert.equal(validCoordination({ decisions: [decision(), { ...decision(), id: 'duplicate-topic' }] }), false)
})

test('传递前置交接撤销后，不能借用中间卡的旧交接继续下游', () => {
  const board = demo()
  const [a, b, c] = board.tasks
  a.coordination = { handoff: { ready: true, summary: '基础接口' } }
  b.coordination = { dependencies: [{ taskId: a.id, readyWhen: 'handoff', requirement: '接口' }], handoff: { ready: true, summary: '界面接口' } }
  c.coordination = { dependencies: [{ taskId: b.id, readyWhen: 'handoff', requirement: '界面' }] }
  assert.equal(coordinationContext(c, board).dependencies[0].satisfied, true)
  a.coordination.handoff!.ready = false
  assert.match(coordinationContext(c, board).startBlockers[0], /前置链尚未就绪/)
  a.coordination.handoff!.ready = true
  assert.equal(coordinationContext(c, board).dependencies[0].satisfied, true)
  b.status = 'done'
  c.coordination.dependencies![0].readyWhen = 'done'
  board.tasks = [b, c]
  assert.deepEqual(coordinationContext(c, board).startBlockers, [], '已人工验收是稳定交付边界，更早的历史卡删除不扩散阻塞')
})

test('人工保存交接校验版本且幂等，替代和撤销留痕，旧客户端保存与重启均不丢决定', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-coordination-'))
  let store = await BoardStore.open(directory)
  try {
    await store.replace(0, demo())
    const task = () => store.snapshot().tasks[0]
    const save = (coordination: TaskCoordination, operationId = randomUUID(), expectedVersion = task().version!) =>
      handleUpdateCoordination({ store }, task().id, { coordination, operationId, expectedVersion })
    const operationId = randomUUID()
    const expectedVersion = task().version!
    await save({ group: '质控迁移', decisions: [decision()] }, operationId, expectedVersion)
    const first = store.snapshot()
    await save({ group: '质控迁移', decisions: [decision()] }, operationId, expectedVersion)
    assert.deepEqual(store.snapshot(), first)
    await assert.rejects(save({ group: '过期草稿' }, randomUUID(), expectedVersion), /任务已更新/)
    await save({ group: '质控迁移', decisions: [{ ...decision('仅传 vtPatno'), status: 'withdrawn' }] })
    assert.match(task().activity.at(-1)!.text, /门诊号优先/)
    assert.match(task().activity.at(-1)!.text, /withdrawn/)
    const oldClient = store.snapshot()
    delete oldClient.tasks[0].coordination
    await store.replace(oldClient.revision!, oldClient)
    assert.equal(task().coordination!.decisions![0].status, 'withdrawn')
    await assert.rejects(save({ dependencies: [{ taskId: task().id, readyWhen: 'handoff', requirement: '自身' }] }), /自身/)
    await assert.rejects(save({ dependencies: [{ taskId: 'missing', readyWhen: 'handoff', requirement: '接口' }] }), /不存在/)
    await store.close()
    store = await BoardStore.open(directory)
    assert.equal(task().coordination!.decisions![0].conclusion, '仅传 vtPatno')
  } finally { await store.close(); await rm(directory, { recursive: true, force: true }) }
})

test('重新打开、需求变化和审查退回会使既有交接失效，普通评论不影响交接', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-handoff-'))
  const store = await BoardStore.open(directory)
  try {
    await store.replace(0, demo())
    await store.mutate(undefined, (b) => { b.tasks[0].coordination = { handoff: { ready: true, summary: '已交付接口' } } })
    await store.mutate(undefined, (b) => { b.tasks[0].activity.push({ id: randomUUID(), kind: 'comment', text: '普通评论', createdAt: Date.now() }) })
    assert.equal(store.snapshot().tasks[0].coordination!.handoff!.ready, true)
    await store.mutate(undefined, (b) => { b.tasks[0].description += '补充需求' })
    assert.equal(store.snapshot().tasks[0].coordination!.handoff!.ready, false)
    await store.mutate(undefined, (b) => { b.tasks[0].status = 'in_review'; b.tasks[0].coordination!.handoff!.ready = true })
    await store.mutate(undefined, (b) => { b.tasks[0].status = 'todo' })
    assert.equal(store.snapshot().tasks[0].coordination!.handoff!.ready, false)
    await store.mutate(undefined, (b) => { b.tasks[0].coordination!.handoff!.ready = true })
    await store.mutate(undefined, (b) => { b.tasks[0].coordination!.decisions = [decision()] })
    assert.equal(store.snapshot().tasks[0].coordination!.handoff!.ready, false)
    await store.mutate(undefined, (b) => { b.tasks[0].coordination!.handoff!.ready = true })
    await store.mutate(undefined, (b) => { b.tasks[0].coordination!.dependencies = [{ taskId: b.tasks[1].id, readyWhen: 'handoff', requirement: '新前置' }] })
    assert.equal(store.snapshot().tasks[0].coordination!.handoff!.ready, false)
  } finally { await store.close(); await rm(directory, { recursive: true, force: true }) }
})

for (const change of ['title', 'add_attachment', 'replace_attachment', 'remove_attachment'] as const) {
  test(`仅变更 ${change} 也撤销旧交接，使已依赖的下游重新等待`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'kanban-handoff-input-'))
    const store = await BoardStore.open(directory)
    try {
      const data = demo()
      const [a, b] = data.tasks
      a.attachments = change === 'add_attachment' ? [] : [{ id: randomUUID(), name: '需求.txt', size: 10, mimeType: 'text/plain', createdAt: Date.now() }]
      a.coordination = { handoff: { ready: true, summary: '原需求已交付' } }
      b.coordination = { dependencies: [{ taskId: a.id, readyWhen: 'handoff', requirement: '原需求交付' }] }
      await store.replace(0, data)
      assert.deepEqual(coordinationContext(store.snapshot().tasks[1], store.snapshot()).startBlockers, [])
      await store.mutate(undefined, (board) => {
        const source = board.tasks[0]
        if (change === 'title') source.title += '变更实际查询规则'
        else if (change === 'remove_attachment') source.attachments = []
        else source.attachments = [{ id: randomUUID(), name: '新需求.txt', size: 20, mimeType: 'text/plain', createdAt: Date.now() }]
      })
      const board = store.snapshot()
      assert.equal(board.tasks[0].coordination?.handoff?.ready, false)
      assert.equal(coordinationContext(board.tasks[1], board).dependencies[0].satisfied, false)
    } finally { await store.close(); await rm(directory, { recursive: true, force: true }) }
  })
}

async function executionFixture() {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-handoff-execution-'))
  const board = await BoardStore.open(directory)
  await mkdir(join(directory, 'other'))
  const data = demo()
  data.projects[0].path = directory
  data.projects.push({ ...data.projects[0], id: 'other', path: join(directory, 'other') })
  data.tasks[2].projectId = 'other'
  await board.replace(0, data)
  const starts: Array<{ taskId: string; prompt: string; finish: () => void }> = []
  let seq = 0
  const connect: CodexConnector = async (cwd, onMessage) => {
    const threadId = `thread-${++seq}`
    return { request: async (method, params) => {
      if (method === 'thread/start' || method === 'thread/resume') return { thread: { id: params.threadId ?? threadId }, cwd, model: 'test', approvalPolicy: 'never', approvalsReviewer: 'user', sandbox: params.sandbox === 'workspace-write'
        ? { type: 'workspaceWrite', networkAccess: false, writableRoots: [cwd], excludeTmpdirEnvVar: true, excludeSlashTmp: true }
        : { type: 'readOnly', networkAccess: false } }
      if (method === 'thread/read') return { thread: { id: params.threadId, turns: [] } }
      if (method === 'turn/start') {
        const turnId = randomUUID()
        const prompt = String((params.input as Array<{ text: string }>)[0].text)
        const taskId = /Kanban 任务 (KB-\d+)/.exec(prompt)?.[1] ?? 'continued'
        starts.push({ taskId, prompt, finish: () => onMessage({ method: 'turn/completed', params: { threadId: params.threadId, turn: { id: turnId, status: 'completed' } } }) })
        return { turn: { id: turnId } }
      }
      throw new Error(method)
    }, respond: () => {}, reject: () => {}, close: async () => {} }
  }
  const service = await CodexService.open(directory, board, connect, { cooldownMs: 0, startIntervalMs: 0 })
  const start = (taskId: string, permission: 'read-only' | 'workspace-write' = 'workspace-write', extra = {}) => service.start(taskId, {
    operationId: randomUUID(), expectedVersion: board.snapshot().tasks.find((t) => t.id === taskId)!.version!,
    permission, model: 'test', approval: 'never', fullAccessConfirmed: false, ...extra,
  })
  return { board, service, starts, start, close: async () => { await service.close(); await board.close(); await rm(directory, { recursive: true, force: true }) } }
}

async function until(check: () => boolean) {
  const deadline = Date.now() + 5000
  while (!check()) { assert.ok(Date.now() < deadline, '执行条件未按预期变化'); await new Promise((resolve) => setTimeout(resolve, 10)) }
}

test('只有人工请求过的下游会在前置交接后执行，发送时读取最新决定；仅设置就绪不自动启动', async () => {
  const f = await executionFixture()
  try {
    await f.board.mutate(undefined, (b) => {
      b.tasks[0].coordination = { decisions: [decision()] }
      b.tasks[1].coordination = { dependencies: [{ taskId: b.tasks[0].id, readyWhen: 'handoff', requirement: '查询接口' }], blockers: [stepBlocker] }
    })
    assert.equal((await f.start('KB-002')).status, 'queued')
    assert.equal('basePrompt' in f.service.list('KB-002')[0], false)
    assert.match(f.service.list('KB-002')[0].queueReason!, /交接就绪/)
    assert.equal(f.starts.length, 0)
    await f.board.mutate(undefined, (b) => {
      b.tasks[0].coordination!.decisions![0].conclusion = '最新确认：仅传 vtPatno'
      b.tasks[0].coordination!.handoff = { ready: true, summary: '查询接口已交付' }
    })
    await until(() => f.starts.length === 1)
    assert.equal(f.starts[0].taskId, 'KB-002')
    assert.equal('basePrompt' in f.service.list('KB-002')[0], false)
    assert.match(f.starts[0].prompt, /最新确认：仅传 vtPatno/)
    assert.doesNotMatch(f.starts[0].prompt, /双号码规则：门诊号优先/)
    assert.match(f.starts[0].prompt, /仅限步骤，不阻塞整卡/)
    assert.equal(f.service.list('KB-001').length, 0)
    assert.equal(f.service.list('KB-003').length, 0)
  } finally { await f.close() }
})

test('同目录写入串行，其他目录仍可并发；前一任务结束后接续已授权排队任务', async () => {
  const f = await executionFixture()
  try {
    await f.start('KB-001')
    await until(() => f.starts.length === 1)
    const second = await f.start('KB-002')
    assert.equal(second.status, 'queued')
    assert.match(second.queueReason!, /同目录任务 KB-001/)
    await f.start('KB-003')
    await until(() => f.starts.some((s) => s.taskId === 'KB-003'))
    assert.equal(f.starts.filter((s) => s.taskId === 'KB-002').length, 0)
    f.starts.find((s) => s.taskId === 'KB-001')!.finish()
    await until(() => f.starts.some((s) => s.taskId === 'KB-002'))
  } finally { await f.close() }
})

test('解除本卡阻塞和更正冲突可继续原排队，单纯协调更新仍阻塞时保持等待', async () => {
  const f = await executionFixture()
  try {
    await f.board.mutate(undefined, (b) => {
      b.tasks[0].coordination = { group: '迁移', decisions: [decision()], blockers: [{ ...stepBlocker, scope: 'task' }] }
      b.tasks[1].coordination = { group: '迁移', decisions: [decision('不同的冲突结论')] }
    })
    const queued = await f.start('KB-001')
    assert.equal(queued.status, 'queued')
    await handleUpdateCoordination({ store: f.board }, 'KB-001', { operationId: randomUUID(), expectedVersion: f.board.snapshot().tasks[0].version,
      coordination: { ...f.board.snapshot().tasks[0].coordination, decisions: [decision('不同的冲突结论')] } })
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.equal(f.service.list('KB-001')[0].status, 'queued')
    await handleUpdateCoordination({ store: f.board }, 'KB-001', { operationId: randomUUID(), expectedVersion: f.board.snapshot().tasks[0].version,
      coordination: { ...f.board.snapshot().tasks[0].coordination, blockers: [{ ...stepBlocker, scope: 'task', status: 'resolved' }] } })
    await until(() => f.starts.length === 1)
    assert.equal(f.service.list('KB-001')[0].id, queued.id)
    assert.match(f.starts[0].prompt, /不同的冲突结论/)
  } finally { await f.close() }
})

test('协调与真实需求同时变更仍取消原排队，不沿用旧执行授权', async () => {
  const f = await executionFixture()
  try {
    await f.board.mutate(undefined, (b) => { b.tasks[0].coordination = { blockers: [{ ...stepBlocker, scope: 'task' }] } })
    await f.start('KB-001')
    await f.board.mutate(undefined, (b) => { b.tasks[0].coordination!.blockers![0].status = 'resolved'; b.tasks[0].description = '新增一组业务需求' })
    await until(() => f.service.list('KB-001')[0].status === 'failed')
    assert.equal(f.starts.length, 0)
  } finally { await f.close() }
})

test('续聊也自动带入更新后的共享决定，重新执行使本卡旧交接失效', async () => {
  const f = await executionFixture()
  try {
    await f.board.mutate(undefined, (b) => { b.tasks[0].coordination = { group: '迁移', decisions: [decision()], handoff: { ready: true, summary: '旧交付' } } })
    const first = await f.start('KB-001')
    await until(() => !!f.service.list('KB-001')[0].turnId)
    assert.equal(f.board.snapshot().tasks[0].coordination!.handoff!.ready, false)
    f.starts[0].finish()
    await until(() => f.service.list('KB-001')[0].status === 'completed')
    await f.board.mutate(undefined, (b) => { b.tasks[0].coordination!.decisions![0].conclusion = '续聊采用最新结论' })
    const message = '继续完成界面，以下是人工引用：\n【任务交接与已确认决定（人工示例）】\n请保留这段文字'
    await f.start('KB-001', 'workspace-write', { parentRunId: first.id, message })
    await until(() => f.starts.length === 2)
    assert.match(f.starts[1].prompt, /续聊采用最新结论/)
    assert.match(f.starts[1].prompt, /继续完成界面/)
    assert.ok(f.starts[1].prompt.startsWith(message))
  } finally { await f.close() }
})

test('刷新上下文从保留的正文追加最新交接，含同名标记的人工原文完全保留', () => {
  const board = demo()
  const task: Task = board.tasks[0]
  task.coordination = { decisions: [decision()] }
  const base = '人工补充：保留现有界面\n【任务交接与已确认决定（人工示例）】\n人工示例正文\n【任务交接记录结束】'
  const first = withCoordinationContext(base, task, board)
  task.coordination.decisions![0].conclusion = '新结论'
  const next = withCoordinationContext(base, task, board)
  assert.ok(first.startsWith(base))
  assert.ok(next.startsWith(base))
  assert.match(next, /人工补充：保留现有界面/)
  assert.match(next, /新结论/)
  assert.doesNotMatch(next, /双号码规则：门诊号优先/)
  assert.equal(next.split('【任务交接记录结束】').length, 3)
})
