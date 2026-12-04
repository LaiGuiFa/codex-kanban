import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { once } from 'node:events'
import { CodexService } from '../server/codex.ts'
import { AttachmentStore } from '../server/attachments.ts'
import { CodexRpc, type CodexConnector, type RpcMessage } from '../server/codex-rpc.ts'
import { BoardStore } from '../server/store.ts'
import { createBoardServer } from '../server/http.ts'
import { createDemoBoard } from '../src/data.ts'
import type { CodexRun, CodexStart } from '../src/codex-types.ts'

function fake(options: { mismatch?: boolean; hold?: boolean; uncertain?: boolean; blockConnect?: boolean; wrongResumeThread?: boolean; emptyWritableRoots?: boolean; extraWritableRoot?: boolean; modelData?: Record<string, unknown>[] } = {}) {
  const calls: { method: string; params: any }[] = []
  const paths: string[] = []
  const answers: { id: string | number; value: any }[] = []
  let notify: (message: RpcMessage) => void = () => {}
  let disconnect: (error: Error) => void = () => {}
  let cwd = ''
  let status = 'completed'
  let turn = 0
  const histories: any[] = []
  let markConnectStarted!: () => void
  const connectStarted = new Promise<void>((resolve) => { markConnectStarted = resolve })
  let releaseConnect: () => void = () => {}
  const send = (method: string, params: any) => notify({ method, params: { threadId: 'thread-test', ...params } })
  const connect: CodexConnector = async (path, onMessage, onFailure) => {
    if (options.blockConnect) await new Promise<void>((resolve) => { releaseConnect = () => { options.blockConnect = false; resolve() }; markConnectStarted() })
    else markConnectStarted()
    cwd = path; notify = onMessage; disconnect = onFailure
    paths.push(path)
    return {
      request: async (method, params) => {
        calls.push({ method, params })
        if (method === 'model/list') return { data: options.modelData ?? [{ model: 'test-model', displayName: '测试模型', isDefault: true }] }
        if (method === 'thread/start' || method === 'thread/resume') return { thread: { id: method === 'thread/resume' && options.wrongResumeThread ? 'wrong-thread' : 'thread-test' }, cwd, model: params.model ?? 'test-model', approvalPolicy: params.approvalPolicy, approvalsReviewer: params.approvalsReviewer,
          sandbox: options.mismatch ? { type: 'dangerFullAccess' } : params.sandbox === 'workspace-write' ? { type: 'workspaceWrite', networkAccess: false, writableRoots: options.extraWritableRoot ? [cwd, join(cwd, '..')] : options.emptyWritableRoots ? [] : [cwd], excludeTmpdirEnvVar: true, excludeSlashTmp: true } : params.sandbox === 'danger-full-access' ? { type: 'dangerFullAccess' } : { type: 'readOnly', networkAccess: false } }
        if (method === 'turn/start') {
          const id = `turn-${++turn}`
          histories.push({ id, status: 'completed', items: [{ type: 'userMessage', content: params.input }, { type: 'agentMessage', text: '测试回复' }] })
          if (options.uncertain) throw new Error('模拟发送后断线')
          if (!options.hold) setTimeout(() => { send('item/completed', { turnId: id, item: { type: 'agentMessage', text: '测试回复' } }); send('turn/completed', { turn: { id, status: 'completed' } }) }, 10)
          return { turn: { id } }
        }
        if (method === 'turn/interrupt') { status = 'interrupted'; setTimeout(() => send('turn/completed', { turn: { id: params.turnId, status } }), 10); return {} }
        if (method === 'thread/read') return { thread: { id: 'thread-test', turns: histories } }
        throw new Error(`Unexpected method: ${method}`)
      },
      respond: (id, value) => answers.push({ id, value }), reject: (id) => answers.push({ id, value: 'rejected' }), close: async () => {},
    }
  }
  return { connect, connectStarted, calls, paths, answers, send, releaseConnect: () => releaseConnect(), disconnect: () => disconnect(new Error('模拟连接中断')), approve: (id: number, method = 'item/commandExecution/requestApproval') => notify({ id, method, params: { threadId: 'thread-test', turnId: `turn-${turn}`, command: 'echo test', cwd } }) }
}

async function fixture(options: Parameters<typeof fake>[0] = {}, serviceOptions: { maxConcurrent?: number; cooldownMs?: number; startIntervalMs?: number } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-codex-'))
  const board = await BoardStore.open(directory)
  const data = createDemoBoard()
  data.projects = [{ ...data.projects[0], path: directory }]
  data.tasks = [{ ...data.tasks[0], projectId: 'kanban', status: 'todo' }]
  await board.replace(0, data)
  const mock = fake(options)
  const service = await CodexService.open(directory, board, mock.connect, { startIntervalMs: 0, ...serviceOptions })
  const args = (changes: Partial<CodexStart> = {}): CodexStart => ({ operationId: randomUUID(), expectedVersion: board.snapshot().tasks[0].version!, model: 'test-model', permission: 'read-only', approval: 'never', fullAccessConfirmed: false, ...changes })
  const taskId = data.tasks[0].id
  return { directory, board, mock, service, args, taskId, close: async () => { await service.close(); await board.close(); await rm(directory, { recursive: true }) } }
}
async function waitFor(service: CodexService, taskId: string, check: (run: CodexRun) => boolean) {
  const deadline = performance.now() + 10_000
  while (performance.now() < deadline) {
    const run = service.list(taskId)[0]
    if (run && check(run)) return run
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.fail(JSON.stringify(service.list(taskId)))
}

const execGit = promisify(execFile)
const branchGit = (cwd: string, ...args: string[]) => execGit('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], { cwd, windowsHide: true })
async function prepareBranches(f: Awaited<ReturnType<typeof fixture>>, bind = true) {
  await branchGit(f.directory, 'init', '-q', '-b', 'main')
  await branchGit(f.directory, '-c', 'user.name=Kanban test', '-c', 'user.email=kanban-test@example.invalid', 'commit', '-qm', 'branch fixture', '--allow-empty')
  await branchGit(f.directory, 'branch', 'other')
  if (bind) await f.board.mutate(undefined, (board) => { board.tasks[0].targetBranch = 'main' })
}

test('阶段5：启动快照采集期间断连，落盘后仍登记无可靠结束，重启不保留假活动轮次', async () => {
  const f = await fixture()
  const begin = f.service.evidence.beginRound.bind(f.service.evidence)
  let entered!: () => void, release!: () => void
  const started = new Promise<void>((done) => { entered = done })
  const held = new Promise<void>((done) => { release = done })
  f.service.evidence.beginRound = async (...args) => { entered(); await held; return begin(...args) }
  try {
    await prepareBranches(f)
    const run = await f.service.start(f.taskId, f.args())
    await started
    f.mock.disconnect()
    await waitFor(f.service, f.taskId, (entry) => entry.status === 'failed')
    release()
    await waitFor(f.service, f.taskId, (entry) => !!entry.evidenceError)
    const round = (await f.service.evidence.summary(f.taskId, 'kanban', f.directory)).rounds.find((entry) => entry.runId === run.id)
    assert.ok(round?.finishedAt); assert.equal(round.end, undefined)
    assert.equal(f.mock.calls.some((call) => call.method === 'turn/start'), false)
    await f.service.close()
    const reopened = await CodexService.open(f.directory, f.board, f.mock.connect)
    try { assert.ok((await reopened.evidence.summary(f.taskId, 'kanban', f.directory)).rounds[0].finishedAt) }
    finally { await reopened.close() }
  } finally { release(); await f.close() }
})

test('阶段5：终态 shard 未挂引用但清单已提交，重启补登记结束且不采恢复时正文', async () => {
  const f = await fixture()
  try {
    const run = await f.service.start(f.taskId, f.args())
    await waitFor(f.service, f.taskId, (entry) => entry.status === 'completed')
    await f.service.close()
    const shardFile = join(f.directory, 'codex-runs', 'runs', `${run.id}.json`)
    const shard = JSON.parse(await readFile(shardFile, 'utf8'))
    delete shard.evidenceStart; delete shard.evidenceEnd; delete shard.evidenceError
    await writeFile(shardFile, JSON.stringify(shard))
    const roots = await readdir(join(f.directory, 'task-evidence'))
    const manifestFile = join(f.directory, 'task-evidence', roots[0], 'manifest.json')
    const manifest = JSON.parse(await readFile(manifestFile, 'utf8'))
    delete manifest.rounds[0].finishedAt; delete manifest.rounds[0].end
    await writeFile(manifestFile, JSON.stringify(manifest))
    const reopened = await CodexService.open(f.directory, f.board, f.mock.connect)
    try {
      const round = (await reopened.evidence.summary(f.taskId, 'kanban', f.directory)).rounds[0]
      assert.ok(round.finishedAt); assert.equal(round.end, undefined); assert.match(round.unavailable!, /缺少当时的结束快照/)
      assert.equal(reopened.list(f.taskId)[0].status, 'completed')
    } finally { await reopened.close() }
  } finally { await f.close() }
})

test('KB-017：旧 Git 任务需明确绑定，首次及继续执行均拒绝分支不符、分离 HEAD 和已删除分支', async () => {
  const f = await fixture()
  try {
    await prepareBranches(f, false)
    await assert.rejects(f.service.start(f.taskId, f.args()), /明确确认并保存目标分支/)
    assert.equal(f.service.list(f.taskId).length, 0)
    await f.board.mutate(undefined, (board) => { board.tasks[0].targetBranch = 'other' })
    await assert.rejects(f.service.start(f.taskId, f.args()), /当前分支「main」.*目标分支「other」/)
    assert.equal(f.mock.calls.length, 0)
    await f.board.mutate(undefined, (board) => { board.tasks[0].targetBranch = 'main' })
    const first = await f.service.start(f.taskId, f.args())
    const completed = await waitFor(f.service, f.taskId, (run) => run.status === 'completed')
    assert.equal(first.targetBranch, 'main')
    assert.equal(completed.targetBranch, 'main')
    const persisted = JSON.parse(await readFile(join(f.directory, 'codex-runs', 'runs', `${first.id}.json`), 'utf8'))
    assert.equal(persisted.targetBranch, 'main')
    await branchGit(f.directory, 'checkout', '-q', 'other')
    const continuation = () => f.service.start(f.taskId, f.args({ parentRunId: first.id, message: '继续检查' }))
    await assert.rejects(continuation(), /当前分支「other」.*目标分支「main」/)
    await branchGit(f.directory, 'checkout', '--detach', '-q', 'HEAD')
    await assert.rejects(continuation(), /分离 HEAD/)
    await branchGit(f.directory, 'checkout', '-q', 'other')
    await branchGit(f.directory, 'branch', '-D', 'main')
    await assert.rejects(continuation(), /不存在或已删除/)
    assert.equal(f.mock.calls.filter((call) => call.method === 'turn/start').length, 1)
    assert.equal(f.mock.calls.filter((call) => call.method === 'thread/resume').length, 0)
    await assert.rejects(f.board.mutate(undefined, (board) => { board.tasks[0].targetBranch = 'other' }), /目标分支已锁定/)
  } finally { await f.close() }
})

test('KB-017：无提交及读取失败均在连接 Codex 前阻止，非 Git 原流程无需绑定', async () => {
  const f = await fixture()
  try {
    await branchGit(f.directory, 'init', '-q', '-b', 'main')
    await assert.rejects(f.service.start(f.taskId, f.args()), /尚无提交/)
    await writeFile(join(f.directory, '.git', 'HEAD'), 'broken\n')
    await assert.rejects(f.service.start(f.taskId, f.args()), /无法读取.*Git/)
    assert.equal(f.mock.calls.length, 0)
    assert.equal(f.service.list(f.taskId).length, 0)
  } finally { await f.close() }
  const plain = await fixture()
  try {
    await plain.service.start(plain.taskId, plain.args())
    await waitFor(plain.service, plain.taskId, (run) => run.status === 'completed')
    assert.equal(plain.board.snapshot().tasks[0].targetBranch, undefined)
  } finally { await plain.close() }
})

test('KB-017：排队后人工切分支，实际派发前阻止且沿用原并发限制', async () => {
  const f = await fixture({ hold: true }, { maxConcurrent: 1, cooldownMs: 0 })
  try {
    await prepareBranches(f)
    await f.board.mutate(undefined, (board) => { board.tasks.push({ ...board.tasks[0], id: 'branch-queued' }) })
    await f.service.start(f.taskId, f.args())
    const first = await waitFor(f.service, f.taskId, (run) => run.status === 'running' && !!run.turnId)
    const queued = await f.service.start('branch-queued', f.args({ expectedVersion: f.board.snapshot().tasks[1].version! }))
    assert.equal(queued.status, 'queued')
    assert.equal(queued.targetBranch, 'main')
    await branchGit(f.directory, 'checkout', '-q', 'other')
    f.mock.send('turn/completed', { turn: { id: first.turnId, status: 'completed' } })
    await waitFor(f.service, f.taskId, (run) => run.status === 'completed')
    await f.board.mutate(undefined, (board) => { board.tasks[0].status = 'in_review' })
    const blocked = await waitFor(f.service, 'branch-queued', (run) => run.status === 'failed')
    assert.match(blocked.error!, /当前分支「other」.*目标分支「main」/)
    assert.equal(f.board.snapshot().tasks[1].status, 'todo')
    assert.equal(f.mock.calls.filter((call) => call.method === 'turn/start').length, 1)
    assert.equal(f.mock.paths.length, 1)
    assert.equal(f.service.queueSnapshot().maxConcurrent, 1)
  } finally { await f.close() }
})

test('KB-017：连接等待期间切换分支，发送前复查且不覆盖工作区内容', async () => {
  const f = await fixture({ blockConnect: true })
  try {
    await prepareBranches(f)
    await writeFile(join(f.directory, 'user-changes.txt'), '人工未提交内容\n')
    await f.service.start(f.taskId, f.args())
    await f.mock.connectStarted
    await branchGit(f.directory, 'checkout', '-q', 'other')
    f.mock.releaseConnect()
    const blocked = await waitFor(f.service, f.taskId, (run) => run.status === 'failed')
    assert.match(blocked.error!, /当前分支「other」.*目标分支「main」/)
    assert.equal(f.mock.calls.some((call) => call.method === 'turn/start'), false)
    assert.equal(f.board.snapshot().tasks[0].status, 'todo')
    assert.equal(await readFile(join(f.directory, 'user-changes.txt'), 'utf8'), '人工未提交内容\n')
    assert.equal((await branchGit(f.directory, 'branch', '--show-current')).stdout.trim(), 'other')
  } finally { f.mock.releaseConnect(); await f.close() }
})

test('KB-017：旧会话无可靠分支记录时禁止续聊，允许确认分支后新开执行', async () => {
  const f = await fixture()
  let reopened: CodexService | undefined
  try {
    await prepareBranches(f)
    const first = await f.service.start(f.taskId, f.args())
    await waitFor(f.service, f.taskId, (run) => run.status === 'completed')
    await f.service.close()
    const file = join(f.directory, 'codex-runs', 'runs', `${first.id}.json`)
    const legacy = JSON.parse(await readFile(file, 'utf8'))
    delete legacy.targetBranch
    delete legacy.gitBaseline
    await writeFile(file, JSON.stringify(legacy))
    reopened = await CodexService.open(f.directory, f.board, f.mock.connect)
    await assert.rejects(reopened.start(f.taskId, f.args({ parentRunId: first.id, message: '继续' })), /缺少可靠分支记录/)
    const fresh = await reopened.start(f.taskId, f.args())
    const completed = await waitFor(reopened, f.taskId, (run) => run.id === fresh.id && run.status === 'completed')
    assert.equal(completed.targetBranch, 'main')
    assert.equal(f.mock.calls.filter((call) => call.method === 'thread/resume').length, 0)
  } finally { await reopened?.close(); await f.close() }
})

test('KB-017：同分支可续聊，已执行任务退回待办后仍禁止改绑及清除', async () => {
  const f = await fixture({}, { cooldownMs: 0 })
  try {
    await prepareBranches(f)
    const first = await f.service.start(f.taskId, f.args())
    await waitFor(f.service, f.taskId, (run) => run.status === 'completed')
    await f.board.mutate(undefined, (board) => { board.tasks[0].status = 'todo' })
    for (const targetBranch of ['other', undefined]) {
      await assert.rejects(f.board.mutate(undefined, (board) => { board.tasks[0].targetBranch = targetBranch }), /目标分支已锁定/)
    }
    const second = await f.service.start(f.taskId, f.args({ parentRunId: first.id, message: '继续同分支检查' }))
    const completed = await waitFor(f.service, f.taskId, (run) => run.id === second.id && run.status === 'completed')
    assert.equal(completed.targetBranch, 'main')
    assert.equal(completed.gitBaseline?.branch, 'main')
    assert.equal(f.mock.calls.filter((call) => call.method === 'thread/resume').length, 1)
    assert.equal(f.mock.calls.filter((call) => call.method === 'turn/start').length, 2)
    assert.equal((await branchGit(f.directory, 'branch', '--show-current')).stdout.trim(), 'main')
  } finally { await f.close() }
})

test('重启门禁复用执行状态判断，活动和结果未知会话均拒绝，完成后允许', async () => {
  const f = await fixture({ hold: true })
  try {
    await f.service.start(f.taskId, f.args({ approval: 'on-request' }))
    await assert.rejects(f.service.prepareRestart(), /先停止或同步历史/)
    const run = await waitFor(f.service, f.taskId, (run) => run.status === 'running' && !!run.turnId)
    await assert.rejects(f.service.prepareRestart(), /先停止或同步历史/)
    f.mock.approve(42)
    await waitFor(f.service, f.taskId, (run) => run.status === 'waiting_approval')
    await assert.rejects(f.service.prepareRestart(), /先停止或同步历史/)
    f.mock.send('turn/completed', { turn: { id: run.turnId, status: 'completed' } })
    await waitFor(f.service, f.taskId, (run) => run.status === 'completed')
    await assert.doesNotReject(f.service.prepareRestart())
    await assert.rejects(f.service.start(f.taskId, f.args()), /服务正在关闭/)
  } finally { await f.close() }
  const unknown = await fixture({ uncertain: true })
  try {
    const run = await unknown.service.start(unknown.taskId, unknown.args())
    await waitFor(unknown.service, unknown.taskId, (run) => run.status === 'disconnected')
    await assert.rejects(unknown.service.prepareRestart(), /先停止或同步历史/)
    await unknown.service.refresh(run.id)
    await assert.doesNotReject(unknown.service.prepareRestart())
  } finally { await unknown.close() }
})

test('重启准备与启动请求共用串行队列，检查在途启动且通过后不再接收新执行', async () => {
  const f = await fixture({ hold: true })
  try {
    const starting = f.service.start(f.taskId, f.args())
    const restarting = assert.rejects(f.service.prepareRestart(), /先停止或同步历史/)
    await starting; await restarting
  } finally { await f.close() }
  const idle = await fixture()
  try {
    const restarting = idle.service.prepareRestart()
    const starting = assert.rejects(idle.service.start(idle.taskId, idle.args()), /服务正在关闭/)
    await restarting; await starting
    assert.equal(idle.mock.calls.filter((call) => call.method === 'turn/start').length, 0)
  } finally { await idle.close() }
})

test('模拟 App Server：配置、需求快照、幂等和继续会话，结束不越过人工验收', async () => {
  const f = await fixture()
  try {
    assert.deepEqual(await f.service.models('kanban'), [{ id: 'test-model', name: '测试模型', isDefault: true }])
    const args = f.args()
    const first = await f.service.start(f.taskId, args)
    assert.equal((await f.service.start(f.taskId, args)).id, first.id)
    await assert.rejects(f.service.start(f.taskId, { ...args, model: 'different' }), /不同执行请求/)
    const finished = await waitFor(f.service, f.taskId, (run) => run.status === 'completed')
    assert.equal(finished.output, '测试回复'); assert.equal(finished.effective?.model, 'test-model')
    assert.deepEqual(finished.turnPolicy, { type: 'readOnly', networkAccess: false })
    assert.equal(Object.hasOwn(f.mock.calls.find((call) => call.method === 'turn/start')!.params, 'effort'), false)
    assert.match(finished.prompt, /人工审查/)
    assert.equal(f.board.snapshot().tasks[0].status, 'in_progress')
    assert.equal(f.board.snapshot().tasks[0].description, createDemoBoard().tasks[0].description)
    await f.service.start(f.taskId, f.args({ parentRunId: first.id, message: '请继续核对' }))
    await waitFor(f.service, f.taskId, (run) => run.status === 'completed')
    assert.equal(f.mock.calls.filter((call) => call.method === 'thread/start').length, 1)
    assert.equal(f.mock.calls.filter((call) => call.method === 'thread/resume').length, 1)
    assert.equal(f.mock.calls.filter((call) => call.method === 'turn/start').length, 2)
    const shards = (await readdir(join(f.directory, 'codex-runs/runs'))).filter((name) => name.endsWith('.json'))
    assert.equal(shards.length, 2)
    const persisted = JSON.parse(await readFile(join(f.directory, 'codex-runs/runs', `${first.id}.json`), 'utf8'))
    assert.equal(persisted.id, first.id)
  } finally { await f.close() }
})

const effortModels = [{
  model: 'test-model', displayName: '测试模型', isDefault: true, defaultReasoningEffort: 'high',
  supportedReasoningEfforts: ['low', 'high', 'max', 'ultra', 'future-effort'].map((reasoningEffort) => ({ reasoningEffort, description: `${reasoningEffort} description` })),
}, { model: 'light-model', displayName: '轻量模型', isDefault: false, supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'low only' }] }]

test('模型列表保留动态思考强度、默认值，忽略无效选项且缓存不被调用方修改', async () => {
  const f = await fixture({ modelData: [{ ...effortModels[0], supportedReasoningEfforts: [...effortModels[0].supportedReasoningEfforts, null, { reasoningEffort: '' }, { reasoningEffort: 42 }] }] })
  try {
    const models = await f.service.models('kanban')
    assert.deepEqual(models[0], { id: 'test-model', name: '测试模型', isDefault: true, supportedReasoningEfforts: effortModels[0].supportedReasoningEfforts, defaultReasoningEffort: 'high' })
    models[0].supportedReasoningEfforts!.pop()
    assert.equal((await f.service.models('kanban'))[0].supportedReasoningEfforts!.length, 5)
  } finally { await f.close() }
})

test('思考强度需与实际所选模型能力匹配，无效请求不启动会话或变更任务', async () => {
  const f = await fixture({ modelData: effortModels })
  try {
    for (const reasoningEffort of [null, 42, '', ' ', 'unsupported', 'x'.repeat(101)]) {
      await assert.rejects(f.service.start(f.taskId, { ...f.args(), reasoningEffort }), /执行参数无效|不支持该思考强度/)
    }
    await assert.rejects(f.service.start(f.taskId, f.args({ model: 'light-model', reasoningEffort: 'high' })), /不支持该思考强度/)
    await assert.rejects(f.service.start(f.taskId, f.args({ model: 'missing', reasoningEffort: 'low' })), /不支持该思考强度/)
    assert.equal(f.service.list(f.taskId).length, 0)
    assert.equal(f.board.snapshot().tasks[0].status, 'todo')
    assert.equal(f.mock.calls.some((call) => call.method === 'thread/start' || call.method === 'turn/start'), false)
  } finally { await f.close() }
})

test('思考强度传入真实轮次参数，参与幂等和续接校验，保存后重启仍保留', async () => {
  const f = await fixture({ modelData: effortModels })
  try {
    const args = f.args({ model: 'default', reasoningEffort: 'high' })
    const first = await f.service.start(f.taskId, args)
    assert.equal((await f.service.start(f.taskId, args)).id, first.id)
    await assert.rejects(f.service.start(f.taskId, { ...args, reasoningEffort: 'low' }), /不同执行请求/)
    await waitFor(f.service, f.taskId, (run) => run.status === 'completed')
    const resume = f.args({ model: 'default', parentRunId: first.id, message: '继续检查' })
    await assert.rejects(f.service.start(f.taskId, resume), /思考强度/)
    await assert.rejects(f.service.start(f.taskId, { ...resume, reasoningEffort: 'low' }), /思考强度/)
    await f.service.start(f.taskId, { ...resume, reasoningEffort: 'high' })
    const continued = await waitFor(f.service, f.taskId, (run) => run.parentRunId === first.id && run.status === 'completed')
    assert.equal(continued.requested.reasoningEffort, 'high')
    assert.deepEqual(f.mock.calls.filter((call) => call.method === 'turn/start').map((call) => call.params.effort), ['high', 'high'])
    await f.service.close()
    const reopened = await CodexService.open(f.directory, f.board, f.mock.connect)
    try { assert.deepEqual(reopened.list(f.taskId).map((run) => run.requested.reasoningEffort), ['high', 'high']) }
    finally { await reopened.close() }
  } finally { await f.close() }
})

test('模型新增档位直接透传，不被固定枚举截断', async () => {
  for (const reasoningEffort of ['max', 'ultra', 'future-effort']) {
    const f = await fixture({ modelData: effortModels })
    try {
      await f.service.start(f.taskId, f.args({ reasoningEffort }))
      await waitFor(f.service, f.taskId, (run) => run.status === 'completed')
      assert.equal(f.mock.calls.find((call) => call.method === 'turn/start')!.params.effort, reasoningEffort)
    } finally { await f.close() }
  }
})

test('排队执行保留已选择的思考强度，出队后仍发送相同档位', async () => {
  const f = await fixture({ modelData: effortModels, hold: true }, { maxConcurrent: 1, cooldownMs: 0 })
  try {
    await f.board.mutate(undefined, (board) => { board.tasks.push({ ...board.tasks[0], id: 'effort-queued' }) })
    await f.service.start(f.taskId, f.args({ reasoningEffort: 'high' }))
    const first = await waitFor(f.service, f.taskId, (run) => run.status === 'running' && !!run.turnId)
    const queued = await f.service.start('effort-queued', f.args({ expectedVersion: f.board.snapshot().tasks[1].version!, reasoningEffort: 'low' }))
    assert.equal(queued.status, 'queued')
    assert.equal(queued.requested.reasoningEffort, 'low')
    f.mock.send('turn/completed', { turn: { id: first.turnId, status: 'completed' } })
    await waitFor(f.service, f.taskId, (run) => run.status === 'completed')
    await f.board.mutate(undefined, (board) => { board.tasks[0].status = 'in_review' })
    const started = await waitFor(f.service, 'effort-queued', (run) => run.status === 'running' && !!run.turnId)
    assert.equal(started.requested.reasoningEffort, 'low')
    assert.deepEqual(f.mock.calls.filter((call) => call.method === 'turn/start').map((call) => call.params.effort), ['high', 'low'])
    f.mock.send('turn/completed', { turn: { id: started.turnId, status: 'completed' } })
    await waitFor(f.service, 'effort-queued', (run) => run.status === 'completed')
  } finally { await f.close() }
})

test('项目编辑后已开始任务读取模型和继续执行沿用旧目录，新任务使用新目录', async () => {
  const f = await fixture()
  try {
    const first = await f.service.start(f.taskId, f.args())
    await waitFor(f.service, f.taskId, (run) => run.status === 'completed')
    const newPath = join(f.directory, 'new-project')
    await mkdir(newPath)
    await f.board.mutate(undefined, (board) => {
      board.projects[0].name = '修改后的项目'; board.projects[0].path = newPath
      const task = { ...board.tasks[0], id: 'new-task', status: 'todo' as const }
      delete task.projectSnapshot
      board.tasks.push(task)
    })
    await f.service.models('kanban', f.taskId)
    assert.equal(f.mock.paths.at(-1), f.directory)
    await f.service.models('kanban')
    assert.equal(f.mock.paths.at(-1), newPath)
    await assert.rejects(f.service.models('kanban', 'missing'), /任务不存在/)
    await f.service.start(f.taskId, f.args({ parentRunId: first.id, message: '继续原项目' }))
    const resumed = await waitFor(f.service, f.taskId, (run) => run.parentRunId === first.id && run.status === 'completed')
    assert.equal(resumed.cwd, f.directory)
    assert.equal(f.mock.calls.filter((call) => call.method === 'turn/start').at(-1)!.params.cwd, f.directory)
    const fresh = f.board.snapshot().tasks.find((task) => task.id === 'new-task')!
    const run = await f.service.start(fresh.id, f.args({ expectedVersion: fresh.version }))
    await waitFor(f.service, fresh.id, (entry) => entry.status === 'completed')
    assert.equal(run.cwd, newPath)
    assert.equal(f.board.snapshot().tasks.find((task) => task.id === fresh.id)!.projectSnapshot!.path, newPath)
  } finally { await f.close() }
})

test('权限不匹配时保留真实会话 ID，但绝不发送任务', async () => {
  const f = await fixture({ mismatch: true })
  try {
    const before = f.board.snapshot()
    await f.service.start(f.taskId, f.args())
    const run = await waitFor(f.service, f.taskId, (run) => run.status === 'failed')
    assert.equal(run.threadId, 'thread-test'); assert.match(run.error!, /未发送任务/)
    assert.equal(f.mock.calls.some((call) => call.method === 'turn/start'), false)
    assert.deepEqual(f.board.snapshot(), before)
    assert.equal(f.service.queueSnapshot().inProgressCount, 0)
  } finally { await f.close() }
})

test('执行中断连清理连接和审批，允许同步历史后继续执行', async () => {
  const f = await fixture({ hold: true }, { cooldownMs: 0 })
  try {
    await f.service.start(f.taskId, f.args({ approval: 'on-request' }))
    const started = await waitFor(f.service, f.taskId, (run) => run.status === 'running' && !!run.turnId)
    f.mock.approve(42)
    const waiting = await waitFor(f.service, f.taskId, (run) => run.status === 'waiting_approval')
    f.mock.disconnect()
    const disconnected = await waitFor(f.service, f.taskId, (run) => run.status === 'disconnected')
    assert.deepEqual(disconnected.pendingApprovals, [])
    await assert.rejects(f.service.decide(started.id, waiting.pendingApprovals[0].id, true), /审批已失效/)
    await f.service.refresh(started.id)
    assert.equal(f.service.list(f.taskId)[0].status, 'completed')
    await f.service.start(f.taskId, f.args({ parentRunId: started.id, message: '继续执行', approval: 'on-request' }))
    await waitFor(f.service, f.taskId, (run) => run.id !== started.id && !!run.turnId)
    assert.equal(f.mock.calls.filter((call) => call.method === 'turn/start').length, 2)
  } finally { await f.close() }
})

test('任务进入进行中后、消息发送前断连，恢复原任务状态和活动', async () => {
  const f = await fixture({ hold: true })
  const before = f.board.snapshot().tasks[0]
  let restoredTask!: () => void
  const restoredTaskSaved = new Promise<void>((resolve) => { restoredTask = resolve })
  const unsubscribe = f.board.onMutated((previous, next) => {
    if (previous.tasks[0].status === 'todo' && next.tasks[0].status === 'in_progress') f.mock.disconnect()
    if (previous.tasks[0].status === 'in_progress' && next.tasks[0].status === 'todo') restoredTask()
  })
  try {
    await f.service.start(f.taskId, f.args())
    await waitFor(f.service, f.taskId, (run) => run.status === 'failed')
    await restoredTaskSaved
    const restored = f.board.snapshot().tasks[0]
    assert.equal(restored.status, before.status)
    assert.equal(restored.updatedAt, before.updatedAt)
    assert.deepEqual(restored.activity, before.activity)
    assert.equal(f.service.queueSnapshot().coolingSlots.length, 0)
    assert.equal(f.mock.calls.some((call) => call.method === 'turn/start'), false)
  } finally { unsubscribe(); await f.close() }
})

test('连接等待期间任务已修改时拒绝发送，不覆盖人工状态', async () => {
  const f = await fixture({ blockConnect: true })
  try {
    await f.service.start(f.taskId, f.args())
    await f.mock.connectStarted
    await f.board.mutate(undefined, (board) => { board.tasks[0].title = '人工更新' })
    const before = f.board.snapshot()
    f.mock.releaseConnect()
    await waitFor(f.service, f.taskId, (run) => run.status === 'failed')
    assert.deepEqual(f.board.snapshot(), before)
    assert.equal(f.mock.calls.some((call) => call.method === 'turn/start'), false)
  } finally { f.mock.releaseConnect(); await f.close() }
})

for (const point of ['status_saved', 'prompt_saved'] as const) {
  for (const change of ['scope', 'decision', 'project'] as const) {
    test(`发送末段 ${point} 后 ${change} 变化，按任务范围及固定目录核验`, async () => {
      const f = await fixture({ hold: true })
      await f.board.mutate(undefined, (board) => {
        board.tasks[0].coordination = { group: '迁移' }
        board.tasks.push({ ...structuredClone(board.tasks[0]), id: 'decision-source', coordination: {
          group: '迁移', decisions: [{ id: 'd1', topic: '字段', conclusion: '旧结论', status: 'confirmed' }],
        } })
      })
      let runningEvents = 0
      let edited: Promise<unknown> | undefined
      const unsubscribe = f.service.onChanged((event) => {
        if (event.status !== 'running' || edited) return
        if (++runningEvents !== (point === 'status_saved' ? 1 : 2)) return
        edited = f.board.mutate(undefined, (board) => {
          if (change === 'scope') board.tasks[0].title = '人工更新的任务范围'
          if (change === 'decision') board.tasks[1].coordination!.decisions![0].conclusion = '人工最新结论'
          if (change === 'project') board.projects[0].path = join(f.directory, 'changed-project')
        })
      })
      try {
        await f.service.start(f.taskId, f.args())
        if (change === 'project') {
          await waitFor(f.service, f.taskId, (run) => !!run.turnId)
          assert.equal(f.mock.calls.find((call) => call.method === 'turn/start')!.params.cwd, f.directory)
          assert.equal(f.board.snapshot().tasks[0].projectSnapshot?.path, f.directory)
        } else if (point === 'status_saved' && change === 'decision') {
          const run = await waitFor(f.service, f.taskId, (run) => run.status === 'failed' || !!run.turnId)
          const sent = f.mock.calls.find((call) => call.method === 'turn/start')
          if (run.status === 'failed') assert.equal(sent, undefined)
          else assert.match(sent!.params.input[0].text, /人工最新结论/)
        } else {
          const failed = await waitFor(f.service, f.taskId, (run) => run.status === 'failed')
          assert.match(failed.error!, /已更新/)
          assert.equal(f.mock.calls.some((call) => call.method === 'turn/start'), false)
        }
        assert.ok(edited)
        await edited
        const board = f.board.snapshot()
        if (change === 'scope') assert.equal(board.tasks[0].title, '人工更新的任务范围')
        if (change === 'decision') assert.equal(board.tasks[1].coordination!.decisions![0].conclusion, '人工最新结论')
        if (change === 'project') assert.equal(board.projects[0].path, join(f.directory, 'changed-project'))
      } finally { unsubscribe(); await f.close() }
    })
  }
}

test('同一任务多次满载退出只占一个冷却槽位，进行中任务可复用名额', async () => {
  const f = await fixture({}, { maxConcurrent: 2, cooldownMs: 300_000 })
  try {
    await f.board.mutate(undefined, (board) => { board.tasks.push({ ...board.tasks[0], id: 'occupied-task', status: 'in_progress' }) })
    for (let i = 0; i < 3; i++) {
      await f.board.mutate(undefined, (board) => { board.tasks[0].status = 'in_progress' })
      await f.board.mutate(undefined, (board) => { board.tasks[0].status = 'todo' })
    }
    assert.equal(f.service.queueSnapshot().coolingSlots.length, 1)
    await f.board.mutate(undefined, (board) => { board.tasks[0].status = 'in_progress' })
    const second = f.board.snapshot().tasks[1]
    await f.service.start(second.id, f.args({ expectedVersion: second.version }))
    await waitFor(f.service, second.id, (run) => run.status === 'completed')
    assert.equal(f.service.queueSnapshot().inProgressCount, 2)
  } finally { await f.close() }
})

test('续会话线程不匹配或工作区包含项目外写目录时拒绝发送，规范化空 writableRoots 允许发送', async () => {
  const resumed = await fixture({ wrongResumeThread: true })
  try {
    const first = await resumed.service.start(resumed.taskId, resumed.args())
    await waitFor(resumed.service, resumed.taskId, (run) => run.status === 'completed')
    const before = resumed.mock.calls.filter((call) => call.method === 'turn/start').length
    await resumed.service.start(resumed.taskId, resumed.args({ parentRunId: first.id, message: '继续' }))
    const failed = await waitFor(resumed.service, resumed.taskId, (run) => run.parentRunId === first.id && run.status === 'failed')
    assert.equal(failed.threadId, 'thread-test')
    assert.equal(resumed.mock.calls.filter((call) => call.method === 'turn/start').length, before)
  } finally { await resumed.close() }

  const extra = await fixture({ extraWritableRoot: true })
  try {
    await extra.service.start(extra.taskId, extra.args({ permission: 'workspace-write' }))
    const failed = await waitFor(extra.service, extra.taskId, (run) => run.status === 'failed')
    assert.match(failed.error!, /权限与请求不符/)
    assert.equal(extra.mock.calls.some((call) => call.method === 'turn/start'), false)
  } finally { await extra.close() }

  const normalized = await fixture({ emptyWritableRoots: true })
  try {
    await normalized.service.start(normalized.taskId, normalized.args({ permission: 'workspace-write' }))
    const completed = await waitFor(normalized.service, normalized.taskId, (run) => run.status === 'completed')
    assert.deepEqual(completed.effective?.sandbox.writableRoots, [])
    assert.equal(normalized.mock.calls.some((call) => call.method === 'turn/start'), true)
  } finally { await normalized.close() }
})

test('续会话忽略旧轮次迟到事件', async () => {
  const f = await fixture({ hold: true })
  try {
    const first = await f.service.start(f.taskId, f.args())
    const firstRun = await waitFor(f.service, f.taskId, (run) => !!run.turnId)
    f.mock.send('turn/completed', { turn: { id: firstRun.turnId, status: 'completed' } })
    await waitFor(f.service, f.taskId, (run) => run.id === first.id && run.status === 'completed')

    const second = await f.service.start(f.taskId, f.args({ parentRunId: first.id, message: '继续' }))
    const secondRun = await waitFor(f.service, f.taskId, (run) => run.id === second.id && !!run.turnId)
    f.mock.send('item/completed', { turnId: firstRun.turnId, item: { type: 'agentMessage', text: '迟到的旧输出' } })
    f.mock.send('turn/completed', { turn: { id: firstRun.turnId, status: 'completed' } })
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(f.service.list(f.taskId).find((run) => run.id === second.id)?.status, 'running')
    assert.equal(f.service.list(f.taskId).find((run) => run.id === second.id)?.output, '')

    f.mock.send('item/completed', { turnId: secondRun.turnId, item: { type: 'agentMessage', text: '新轮次输出' } })
    f.mock.send('turn/completed', { turn: { id: secondRun.turnId, status: 'completed' } })
    const finished = await waitFor(f.service, f.taskId, (run) => run.id === second.id && run.status === 'completed')
    assert.equal(finished.output, '新轮次输出')
  } finally { await f.close() }
})

test('Codex 限制额外字段、过期版本、人工状态、全权限确认和同任务重复执行', async () => {
  const f = await fixture({ hold: true })
  try {
    for (const changes of [{ cwd: 'C:\\' }, { actor: 'human' }, { expectedVersion: 100 }, { permission: 'danger-full-access' }, { parentRunId: randomUUID(), message: '伪造关联' }]) await assert.rejects(f.service.start(f.taskId, { ...f.args(), ...changes }))
    assert.equal(f.service.list(f.taskId).length, 0)
    await f.board.mutate(undefined, (board) => { board.tasks[0].status = 'done' })
    await assert.rejects(f.service.start(f.taskId, f.args()), /仅待办/)
    await f.board.mutate(undefined, (board) => { board.tasks[0].status = 'todo' })
    await f.service.start(f.taskId, f.args({ permission: 'workspace-write' }))
    const run = await waitFor(f.service, f.taskId, (run) => !!run.turnId)
    assert.deepEqual(run.turnPolicy, { type: 'workspaceWrite', writableRoots: [f.directory], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true })
    await assert.rejects(f.service.start(f.taskId, f.args()), /同一任务/)
    await f.service.stop(run.id)
    await waitFor(f.service, f.taskId, (run) => run.status === 'interrupted')
    await assert.rejects(f.service.start(f.taskId, f.args({ parentRunId: run.id, message: '不允许静默提权', permission: 'danger-full-access' })), /全权限必须/)
    await f.service.start(f.taskId, f.args({ parentRunId: run.id, message: '人工确认后继续执行', permission: 'danger-full-access', approval: 'on-request', fullAccessConfirmed: true }))
    const continued = await waitFor(f.service, f.taskId, (entry) => entry.parentRunId === run.id && !!entry.turnId)
    assert.equal(continued.threadId, run.threadId)
    assert.equal(continued.requested.permission, 'danger-full-access')
    assert.equal(continued.requested.approval, 'on-request')
    assert.deepEqual(continued.turnPolicy, { type: 'dangerFullAccess' })
  } finally { await f.close() }
})

test('审批仅人工单次决定，拒绝不支持的请求，不自动扩大权限', async () => {
  const f = await fixture({ hold: true })
  try {
    await f.service.start(f.taskId, f.args({ approval: 'on-request' }))
    const run = await waitFor(f.service, f.taskId, (run) => !!run.turnId)
    f.mock.approve(99)
    const waiting = await waitFor(f.service, f.taskId, (run) => run.status === 'waiting_approval')
    assert.equal(f.mock.answers.length, 0)
    await f.service.decide(run.id, waiting.pendingApprovals[0].id, false)
    assert.deepEqual(f.mock.answers, [{ id: 99, value: { decision: 'decline' } }])
    await assert.rejects(f.service.decide(run.id, waiting.pendingApprovals[0].id, true), /失效/)
    f.mock.approve(100, 'item/permissions/requestApproval')
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(f.mock.answers.at(-1)?.value, 'rejected')
    f.mock.approve(101)
    const next = await waitFor(f.service, f.taskId, (run) => run.pendingApprovals.length > 0)
    await f.service.decide(run.id, next.pendingApprovals[0].id, true)
    assert.deepEqual(f.mock.answers.at(-1), { id: 101, value: { decision: 'accept' } })
    assert.equal(f.service.list(f.taskId)[0].requested.permission, 'read-only')
  } finally { await f.close() }
})

test('审批与本轮完成并发时，完成状态优先且过期审批不能复活执行', async () => {
  const f = await fixture({ hold: true })
  try {
    await f.service.start(f.taskId, f.args({ approval: 'on-request' }))
    const run = await waitFor(f.service, f.taskId, (run) => !!run.turnId)
    f.mock.approve(109)
    const waiting = await waitFor(f.service, f.taskId, (run) => run.pendingApprovals.length > 0)
    f.mock.send('turn/completed', { turn: { id: run.turnId, status: 'completed' } })
    await waitFor(f.service, f.taskId, (entry) => entry.status === 'completed')
    await assert.rejects(f.service.decide(run.id, waiting.pendingApprovals[0].id, true), /失效/)
    assert.equal(f.service.list(f.taskId)[0].status, 'completed')
    assert.equal(f.mock.answers.some((answer) => answer.id === 109 && answer.value?.decision === 'accept'), false)
  } finally { await f.close() }
})

test('发送结果未知时阻止重复执行，可同步真实历史，重启不自动发送', async () => {
  const f = await fixture({ uncertain: true })
  try {
    const run = await f.service.start(f.taskId, f.args())
    await waitFor(f.service, f.taskId, (run) => run.status === 'disconnected')
    await assert.rejects(f.service.start(f.taskId, f.args()), /同一任务/)
    await f.service.refresh(run.id)
    assert.equal(f.service.list(f.taskId)[0].status, 'completed')
    assert.equal(f.service.list(f.taskId)[0].output, '测试回复')
    assert.equal(f.mock.calls.filter((call) => call.method === 'turn/start').length, 1)
    await f.service.close()
    const restarted = await CodexService.open(f.directory, f.board, f.mock.connect)
    try { assert.equal(restarted.list(f.taskId)[0].status, 'completed'); assert.equal(f.mock.calls.filter((call) => call.method === 'turn/start').length, 1) }
    finally { await restarted.close() }
  } finally { await f.close() }
})

test('重启将运行记录标记断线；损坏执行记录禁止覆盖', async () => {
  const f = await fixture({ hold: true })
  try {
    const started = await f.service.start(f.taskId, f.args())
    await waitFor(f.service, f.taskId, (run) => !!run.turnId)
    await f.service.close()
    const restarted = await CodexService.open(f.directory, f.board, f.mock.connect)
    try { assert.equal(restarted.list(f.taskId)[0].status, 'disconnected') }
    finally { await restarted.close() }
    const shardPath = join(f.directory, 'codex-runs/runs', `${started.id}.json`)
    await writeFile(shardPath, '{broken')
    await assert.rejects(CodexService.open(f.directory, f.board, f.mock.connect), /损坏/)
    assert.equal(await readFile(shardPath, 'utf8'), '{broken')
  } finally { await f.close() }
})

test('重启恢复状态立即写入磁盘', async () => {
  const f = await fixture({ hold: true })
  try {
    const started = await f.service.start(f.taskId, f.args())
    await waitFor(f.service, f.taskId, (run) => !!run.turnId)
    await f.service.close()
    const path = join(f.directory, 'codex-runs/runs', `${started.id}.json`)
    const record = JSON.parse(await readFile(path, 'utf8'))
    record.status = 'running'
    record.pendingApprovals = []
    await writeFile(path, JSON.stringify(record))
    const restarted = await CodexService.open(f.directory, f.board, f.mock.connect)
    try {
      assert.equal(restarted.list(f.taskId)[0].status, 'disconnected')
      await restarted.close()
      const persisted = JSON.parse(await readFile(path, 'utf8'))
      assert.equal(persisted.status, 'disconnected')
    } finally { await restarted.close() }
  } finally { await f.close() }
})

test('旧版 runs.json 自动无损迁移为分片文件；损坏旧文件拒绝覆盖；超出留存上限仅裁剪最旧终结记录', async () => {
  const f = await fixture()
  try {
    const r1 = await f.service.start(f.taskId, f.args())
    await waitFor(f.service, f.taskId, (run) => run.id === r1.id && run.status === 'completed')
    const r2 = await f.service.start(f.taskId, f.args({ parentRunId: r1.id, message: '第二轮' }))
    await waitFor(f.service, f.taskId, (run) => run.id === r2.id && run.status === 'completed')
    const r3 = await f.service.start(f.taskId, f.args({ parentRunId: r2.id, message: '第三轮' }))
    await waitFor(f.service, f.taskId, (run) => run.id === r3.id && run.status === 'completed')
    await f.service.close()

    // 模拟旧版单一 runs.json 存储并验证自动迁移
    const runsDir = join(f.directory, 'codex-runs/runs')
    const legacyPath = join(f.directory, 'codex-runs/runs.json')
    const allRecords = await Promise.all([r1.id, r2.id, r3.id].map(async (id) => JSON.parse(await readFile(join(runsDir, `${id}.json`), 'utf8'))))
    await rm(runsDir, { recursive: true })
    await writeFile(legacyPath, JSON.stringify(allRecords))

    // 限制最多留存 2 条：最旧已终结记录 r1 被裁剪，r2/r3 保留且旧 runs.json 被清理
    const migrated = await CodexService.open(f.directory, f.board, f.mock.connect, { maxStoredRuns: 2 })
    try {
      const ids = migrated.list(f.taskId).map((run) => run.id)
      assert.equal(ids.length, 2)
      assert.equal(ids.includes(r1.id), false)
      assert.equal(ids.includes(r2.id), true)
      assert.equal(ids.includes(r3.id), true)
      await assert.rejects(readFile(legacyPath, 'utf8'), { code: 'ENOENT' })
      const shardFiles = (await readdir(runsDir)).filter((name) => name.endsWith('.json'))
      assert.equal(shardFiles.length, 2)
    } finally { await migrated.close() }

    // 损坏的旧版 runs.json 必须拒绝启动且不被删除或覆盖
    await writeFile(legacyPath, '{broken-legacy')
    await assert.rejects(CodexService.open(f.directory, f.board, f.mock.connect), /损坏/)
    assert.equal(await readFile(legacyPath, 'utf8'), '{broken-legacy')
  } finally { await f.close() }
})

test('启动阶段关闭可恢复为未发送失败，不遗留项目执行锁', async () => {
  const f = await fixture({ hold: true, blockConnect: true })
  try {
    const run = await f.service.start(f.taskId, f.args())
    await f.mock.connectStarted
    const closing = f.service.close()
    await waitFor(f.service, f.taskId, (entry) => entry.status === 'failed')
    f.mock.releaseConnect()
    await closing
    assert.equal(f.service.list(f.taskId)[0].status, 'failed')
    assert.equal(f.mock.calls.some((call) => call.method === 'turn/start'), false)
    const restarted = await CodexService.open(f.directory, f.board, f.mock.connect)
    try {
      assert.equal(restarted.list(f.taskId)[0].status, 'failed')
      const task = f.board.snapshot().tasks[0]
      await restarted.start(f.taskId, { ...f.args(), expectedVersion: task.version! })
      const resumed = await waitFor(restarted, f.taskId, (entry) => entry.id !== run.id && !!entry.turnId)
      f.mock.send('turn/completed', { turn: { id: resumed.turnId, status: 'completed' } })
      await waitFor(restarted, f.taskId, (entry) => entry.id !== run.id && entry.status === 'completed')
    } finally { await restarted.close() }
  } finally { await f.close() }
})

test('Codex HTTP 接口要求人工配对、CSRF，拒绝 agent、任意路径与活动任务删除', async () => {
  const f = await fixture({ hold: true })
  const server = createBoardServer(f.board, undefined, { uiKey: 'codex-test-key', codex: f.service })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  try {
    const path = `/api/tasks/${f.taskId}/codex/runs`
    assert.equal((await fetch(origin + path)).status, 401)
    const pair = await fetch(origin + '/api/pairing', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ key: 'codex-test-key' }) })
    const { csrf } = await pair.json() as { csrf: string }
    const headers = { Cookie: pair.headers.get('set-cookie')!.split(';')[0], 'X-Kanban-CSRF': csrf, 'Content-Type': 'application/json' }
    assert.equal((await fetch(origin + path, { headers: { ...headers, Authorization: 'Bearer agent' } })).status, 403)
    assert.equal((await fetch(origin + path, { method: 'POST', headers: { ...headers, 'X-Kanban-CSRF': '' }, body: JSON.stringify(f.args()) })).status, 403)
    assert.equal((await fetch(origin + path, { method: 'POST', headers, body: JSON.stringify({ ...f.args(), cwd: f.directory }) })).status, 400)
    const result = await fetch(origin + path, { method: 'POST', headers, body: JSON.stringify(f.args()) })
    assert.equal(result.status, 202)
    const run = await result.json() as CodexRun
    await waitFor(f.service, f.taskId, (entry) => !!entry.turnId)
    const original = f.board.snapshot()
    const deleted = { ...original, tasks: [] }
    const blocked = await fetch(`${origin}/api/board`, { method: 'PUT', headers, body: JSON.stringify({ expectedRevision: original.revision, operationId: randomUUID(), board: deleted }) })
    assert.equal(blocked.status, 409)
    assert.equal((await blocked.json() as { error: string }).error, 'codex_active_task')
    assert.equal(f.board.snapshot().tasks[0].id, f.taskId)
    f.mock.send('turn/completed', { turn: { id: 'turn-1', status: 'completed' } })
    await waitFor(f.service, f.taskId, (run) => run.status === 'completed')
    assert.equal((await fetch(`${origin}/api/codex/runs/${run.id}/refresh`, { method: 'POST', headers, body: '{"permission":"danger-full-access"}' })).status, 400)
    assert.equal(f.mock.calls.filter((call) => call.method === 'turn/start').length, 1)
    const finishedBoard = f.board.snapshot()
    const allowed = await fetch(`${origin}/api/board`, { method: 'PUT', headers, body: JSON.stringify({ expectedRevision: finishedBoard.revision, operationId: randomUUID(), board: { ...finishedBoard, tasks: [] } }) })
    assert.equal(allowed.status, 200)
  } finally { server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done())); await f.close() }
})

test('真实 stdio 传输初始化、消息往返和正常退出时拒绝未完成请求', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-rpc-'))
  const file = join(directory, 'fake-server.mjs')
  await writeFile(file, `import { createInterface } from 'node:readline';
createInterface({input:process.stdin}).on('line', line => {
  const m = JSON.parse(line);
  if (m.method === 'exit-now') process.exit(0);
  else if (m.method === 'invalid-message') process.stdout.write('null\\n');
  else if (m.id !== undefined) process.stdout.write(JSON.stringify({id:m.id,result:{method:m.method}})+'\\n');
});`)
  let failed = false
  const rpc = await CodexRpc.connect(directory, () => {}, () => { failed = true }, { command: process.execPath, args: [file] })
  try {
    assert.deepEqual(await rpc.request('test', {}), { method: 'test' })
    await assert.rejects(rpc.request('invalid-message', {}), /无效协议消息/)
    assert.equal(failed, true)
    await assert.rejects(rpc.request('exit-now', {}), /不可用/)
    assert.equal(failed, true)
  } finally { await rpc.close(); await rm(directory, { recursive: true }) }
})

test('批次3：stdio 异常退出附带脱敏 stderr 诊断且不泄露密钥；挂起进程及继承管道的孙进程在超时内强制回收不卡死关闭', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-rpc-tree-'))
  const authServer = join(directory, 'auth-fail.mjs')
  await writeFile(authServer, `import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (m.method === 'trigger-crash') {
    process.stderr.write('Auth header: Bearer eyJhbGciOiJIUzI1NiJ9.supersecret\\n');
    process.stderr.write('OPENAI_API_KEY=sk-proj-1234567890abcdef Token expired, please login again\\n');
    process.exit(2);
  } else if (m.id !== undefined) {
    process.stdout.write(JSON.stringify({ id: m.id, result: { ok: true } }) + '\\n');
  }
});`)
  let failureMessage = ''
  const failureDone = new Promise<void>((resolve) => {
    void CodexRpc.connect(directory, () => {}, (err) => { failureMessage = err.message; resolve() }, { command: process.execPath, args: [authServer] })
      .then(async (rpc) => {
        await assert.rejects(rpc.request('trigger-crash', {}))
        await rpc.close()
      })
  })
  const treeServer = join(directory, 'tree-hang.mjs')
  await writeFile(treeServer, `import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });
setInterval(() => {}, 10000);
createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (m.method === 'get-grand-pid') {
    process.stdout.write(JSON.stringify({ id: m.id, result: { grandPid: grand.pid } }) + '\\n');
  } else if (m.id !== undefined) {
    process.stdout.write(JSON.stringify({ id: m.id, result: { ok: true } }) + '\\n');
  }
});`)
  try {
    await failureDone
    assert.match(failureMessage, /退出码 2/)
    assert.match(failureMessage, /Bearer \[REDACTED\]/)
    assert.match(failureMessage, /OPENAI_API_KEY=\[REDACTED\]/)
    assert.match(failureMessage, /Token expired/)
    assert.equal(failureMessage.includes('supersecret'), false)
    assert.equal(failureMessage.includes('1234567890abcdef'), false)

    const { sanitizeDiagnosticExcerpt } = await import('../server/codex-rpc.ts')
    const extraRedacted = sanitizeDiagnosticExcerpt([
      'Proxy https://devuser:proxyPass99@corp.internal:8080/v1 failed; ghp_AbCdEfGhIjKlMnOp123456 and github_pat_11AA_secret99',
      '{"access_token": "eyJ_json_secret", "apiKey": "plain_custom_val"} DB_PASSWORD=\'my single secret\' CUSTOM_API_KEY="quoted_secret_val"',
    ].join('\n'))
    for (const secret of ['proxyPass99', 'AbCdEfGhIjKlMnOp123456', '11AA_secret99', 'eyJ_json_secret', 'plain_custom_val', 'my single secret', 'quoted_secret_val']) {
      assert.equal(extraRedacted.includes(secret), false, `不应泄露敏感凭据: ${secret}`)
    }
    assert.match(extraRedacted, /https:\/\/devuser:\[REDACTED\]@corp\.internal:8080/)

    const rpcTree = await CodexRpc.connect(directory, () => {}, () => {}, {
      command: process.execPath,
      args: [treeServer],
      graceMs: 80,
      hardTimeoutMs: 400,
    })
    const { grandPid } = await rpcTree.request('get-grand-pid', {}) as { grandPid: number }
    assert.ok(Number.isSafeInteger(grandPid) && grandPid > 0)
    const startClose = Date.now()
    await rpcTree.close()
    assert.ok(Date.now() - startClose < 5000, 'close() 必须在硬超时上限内返回')
    // 等待操作系统完成进程表回收
    let grandDead = false
    for (let i = 0; i < 40; i++) {
      try { process.kill(grandPid, 0); await new Promise((r) => setTimeout(r, 50)) }
      catch { grandDead = true; break }
    }
    if (!grandDead) { try { process.kill(grandPid, 'SIGKILL') } catch {} }
    assert.equal(grandDead, true, '子进程树中的孙进程应被一并终止')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('全局 /api/codex/models 支持无目录项目回退、缓存与强制刷新，任务支持保存真实模型 ID', async () => {
  const f = await fixture()
  const server = createBoardServer(f.board, undefined, { uiKey: 'codex-models-key', codex: f.service })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  try {
    assert.equal((await fetch(`${origin}/api/codex/models`)).status, 401)
    const pair = await fetch(`${origin}/api/pairing`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ key: 'codex-models-key' }) })
    assert.equal(pair.status, 200)
    const { csrf } = await pair.json() as { csrf: string }
    const headers = { Cookie: pair.headers.get('set-cookie')!.split(';')[0], 'X-Kanban-CSRF': csrf, 'Content-Type': 'application/json' }
    assert.equal((await fetch(`${origin}/api/codex/models?extra=1`, { headers })).status, 400)

    const first = await fetch(`${origin}/api/codex/models`, { headers })
    assert.equal(first.status, 200)
    assert.deepEqual(await first.json(), { models: [{ id: 'test-model', name: '测试模型', isDefault: true }] })
    assert.equal(f.mock.calls.filter((call) => call.method === 'model/list').length, 1)

    await f.board.mutate(undefined, (board) => {
      board.projects.push({ id: 'empty-project', name: '无目录项目', path: '', color: '#9981c3' })
    })
    const cached = await fetch(`${origin}/api/codex/models?projectId=empty-project`, { headers })
    assert.equal(cached.status, 200)
    assert.equal(f.mock.calls.filter((call) => call.method === 'model/list').length, 1)

    const refreshed = await fetch(`${origin}/api/codex/models?refresh=1`, { headers })
    assert.equal(refreshed.status, 200)
    assert.equal(f.mock.calls.filter((call) => call.method === 'model/list').length, 2)

    const board = f.board.snapshot()
    board.tasks[0].modelId = 'gpt-6.2-sol'
    const saved = await fetch(`${origin}/api/board`, { method: 'PUT', headers, body: JSON.stringify({ expectedRevision: board.revision, operationId: randomUUID(), board }) })
    assert.equal(saved.status, 200)
    assert.equal(f.board.snapshot().tasks[0].modelId, 'gpt-6.2-sol')

    const invalid = f.board.snapshot()
    invalid.tasks[0].modelId = '   '
    assert.equal((await fetch(`${origin}/api/board`, { method: 'PUT', headers, body: JSON.stringify({ expectedRevision: invalid.revision, operationId: randomUUID(), board: invalid }) })).status, 400)
  } finally { server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done())); await f.close() }
})


test('Codex 执行上下文可选纳入人工评论与文本类附件，且提示词预览与实际发送完全一致', async () => {
  const f = await fixture()
  const attachments = await AttachmentStore.open(f.directory)
  await f.service.close()
  const service = await CodexService.open(f.directory, f.board, f.mock.connect, { attachments })
  try {
    async function* buf(data: Buffer) { yield data }
    const noteFile = await attachments.save(buf(Buffer.from('接口字段约定：status=ok\n')), 'spec.md')
    const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ioAAAAASUVORK5CYII=', 'base64')
    const imgFile = await attachments.save(buf(pngBytes), 'ui.png')

    await f.board.mutate(undefined, (board) => {
      const task = board.tasks.find((entry) => entry.id === f.taskId)!
      task.attachments = [noteFile, imgFile]
      task.activity.push(
        { id: randomUUID(), kind: 'comment', text: '人工补充：请兼容空列表场景', createdAt: Date.now() },
        { id: randomUUID(), kind: 'comment', text: 'Agent 内部备注不应自动混入', createdAt: Date.now(), source: { kind: 'agent', id: 'a1', label: 'bot' } },
      )
    })

    const preview = await service.previewPrompt(f.taskId, { includeComments: true, includeTextAttachments: true })
    assert.equal(preview.includedComments, 1)
    assert.deepEqual(preview.includedAttachments, ['ui.png', 'spec.md'])
    assert.deepEqual(preview.imageAttachments, [imgFile])
    assert.equal(preview.skippedAttachments.length, 0)
    assert.match(preview.prompt, /人工补充：请兼容空列表场景/)
    assert.equal(preview.prompt.includes('Agent 内部备注不应自动混入'), false)
    assert.match(preview.prompt, /接口字段约定：status=ok/)
    assert.match(preview.prompt, /ui\.png/)
    const automatic = await service.previewPrompt(f.taskId, {})
    assert.deepEqual(automatic.includedAttachments, ['ui.png'])
    assert.match(automatic.skippedAttachments[0], /spec\.md/)
    assert.doesNotMatch(automatic.prompt, /向用户索取/)

    const taskVersion = f.board.snapshot().tasks.find((entry) => entry.id === f.taskId)!.version!
    const started = await service.start(f.taskId, f.args({
      expectedVersion: taskVersion,
      includeComments: true,
      includeTextAttachments: true,
    }))
    await waitFor(service, f.taskId, (run) => run.id === started.id && run.status === 'completed')
    const finalRun = service.list(f.taskId).find((run) => run.id === started.id)!
    assert.equal(finalRun.prompt, preview.prompt)
    const sent = f.mock.calls.find((call) => call.method === 'turn/start')!.params
    assert.deepEqual(sent.input, [{ type: 'text', text: preview.prompt }, { type: 'localImage', path: join(f.directory, 'uploads', `${imgFile.id}.bin`) }])
    assert.deepEqual(finalRun.imageAttachments, [imgFile])
    assert.equal(sent.sandboxPolicy.type, 'readOnly')
    const next = await service.start(f.taskId, f.args({ parentRunId: started.id, message: '继续按图核对' }))
    await waitFor(service, f.taskId, (run) => run.id === next.id && run.status === 'completed')
    assert.deepEqual(f.mock.calls.filter((call) => call.method === 'turn/start').at(-1)!.params.input.slice(1), sent.input.slice(1))
  } finally {
    await service.close()
    await f.close()
  }
})

test('图片读取失败会阻止启动，连接期间文件丢失也不会发送任务或改变任务状态', async () => {
  const f = await fixture({ blockConnect: true })
  const attachments = await AttachmentStore.open(f.directory)
  await f.service.close()
  const service = await CodexService.open(f.directory, f.board, f.mock.connect, { attachments })
  try {
    async function* bytes() { yield Buffer.from('89504e470d0a1a0a', 'hex') }
    const image = await attachments.save(bytes(), '原型.png')
    await f.board.mutate(undefined, (board) => { board.tasks[0].attachments = [image] })
    const started = await service.start(f.taskId, f.args())
    await f.mock.connectStarted
    await rm(join(f.directory, 'uploads', `${image.id}.bin`))
    f.mock.releaseConnect()
    const failed = await waitFor(service, f.taskId, (run) => run.id === started.id && run.status === 'failed')
    assert.match(failed.error!, /原型\.png/)
    assert.equal(f.mock.calls.some((call) => call.method === 'turn/start'), false)
    assert.equal(f.board.snapshot().tasks[0].status, 'todo')
    const preview = await service.previewPrompt(f.taskId, {})
    assert.deepEqual(preview.imageAttachments, [])
    assert.match(preview.skippedAttachments[0], /图片无法读取/)
    await assert.rejects(service.start(f.taskId, f.args()), /任务图片无法读取/)
  } finally { f.mock.releaseConnect(); await service.close(); await f.close() }
})
