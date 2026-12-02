import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { BoardStore } from '../server/store.ts'
import { CodexService } from '../server/codex.ts'
import { SupervisorService, extractJsonObject } from '../server/supervisor.ts'
import { createBoardServer } from '../server/http.ts'
import { createDemoBoard, EXECUTION_COOLDOWN_MS, MAX_IN_PROGRESS_TASKS } from '../src/data.ts'
import { handleUpdateCoordination } from '../server/task-routes.ts'
import { coordinationContext } from '../src/task-coordination.ts'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { CodexConnector, RpcMessage } from '../server/codex-rpc.ts'
import type { CodexStart } from '../src/codex-types.ts'
import { MAX_SUPERVISOR_PROMPT_SHORTCUTS, MAX_SUPERVISOR_PROMPT_TITLE, MAX_SUPERVISOR_PROMPT_LENGTH } from '../src/supervisor-types.ts'

interface MockTurnContext {
  cwd: string
  prompt: string
  developerInstructions?: string
  method: 'thread/start' | 'thread/resume'
  model: string | null
  sandbox: string
  approvalPolicy: string
}

function createMockCodex(responder: (ctx: MockTurnContext) => string | Promise<string>, options: {
  sandboxOverride?: Record<string, unknown>
  failResumeOnce?: boolean
  injectApprovalRequest?: boolean
} = {}) {
  const calls: { method: string; params: any; cwd: string }[] = []
  const rejectedRequests: Array<number | string> = []
  let threadSeq = 0
  let turnSeq = 0
  let failedResume = false

  const connect: CodexConnector = async (cwd, onMessage) => {
    let activeThreadId = ''
    let lastMethod: 'thread/start' | 'thread/resume' = 'thread/start'
    let lastModel: string | null = null
    let lastSandbox = 'read-only'
    let lastApproval = 'never'
    let lastDeveloperInstructions: string | undefined

    return {
      request: async (method, params) => {
        calls.push({ method, params, cwd })
        if (method === 'thread/start' || method === 'thread/resume') {
          if (method === 'thread/resume' && options.failResumeOnce && !failedResume) {
            failedResume = true
            throw new Error('模拟旧线程不存在')
          }
          lastMethod = method
          lastModel = typeof params.model === 'string' ? params.model : null
          lastSandbox = typeof params.sandbox === 'string' ? params.sandbox : 'read-only'
          lastApproval = typeof params.approvalPolicy === 'string' ? params.approvalPolicy : 'never'
          lastDeveloperInstructions = typeof params.developerInstructions === 'string' ? params.developerInstructions : undefined
          activeThreadId = method === 'thread/resume' ? String(params.threadId) : `thread-${++threadSeq}`
          const sandbox = options.sandboxOverride ?? (
            params.sandbox === 'workspace-write'
              ? { type: 'workspaceWrite', networkAccess: false, writableRoots: [], excludeTmpdirEnvVar: true, excludeSlashTmp: true }
              : { type: 'readOnly', networkAccess: false }
          )
          return {
            thread: { id: activeThreadId },
            cwd,
            model: params.model ?? 'gpt-test-model',
            approvalPolicy: params.approvalPolicy,
            approvalsReviewer: params.approvalsReviewer,
            sandbox,
          }
        }
        if (method === 'turn/start') {
          const turnId = `turn-${++turnSeq}`
          const input = Array.isArray(params.input) ? params.input as Array<{ text?: unknown }> : []
          const prompt = String(input[0]?.text ?? '')
          const reply = await responder({
            cwd,
            prompt,
            developerInstructions: lastDeveloperInstructions,
            method: lastMethod,
            model: lastModel,
            sandbox: lastSandbox,
            approvalPolicy: lastApproval,
          })
          setTimeout(() => {
            if (options.injectApprovalRequest) {
              onMessage({ id: 999, method: 'item/commandExecution/requestApproval', params: { threadId: activeThreadId, turnId } })
            }
            onMessage({ method: 'item/completed', params: { threadId: activeThreadId, turnId, item: { type: 'agentMessage', text: reply } } })
            onMessage({ method: 'turn/completed', params: { threadId: activeThreadId, turn: { id: turnId, status: 'completed' } } })
          }, 10)
          return { turn: { id: turnId } }
        }
        if (method === 'turn/interrupt') return {}
        throw new Error(`Unexpected mock method: ${method}`)
      },
      respond: () => {},
      reject: (id) => { rejectedRequests.push(id) },
      close: async () => {},
    }
  }

  return { connect, calls, rejectedRequests }
}

async function setupEnv(
  supervisorResponder: (ctx: MockTurnContext) => string | Promise<string>,
  options: {
    projectPath?: string
    workerResponder?: (ctx: MockTurnContext) => string
    supervisorMockOptions?: Parameters<typeof createMockCodex>[1]
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-supervisor-'))
  const board = await BoardStore.open(directory)
  const data = createDemoBoard()
  data.projects = [{ ...data.projects[0], path: options.projectPath ?? directory }]
  data.tasks = [
    { ...data.tasks[0], id: 'KB-001', projectId: 'kanban', status: 'todo', title: '修复登录校验逻辑', description: '请修改服务端登录校验逻辑并补充测试。' },
    { ...data.tasks[1], id: 'KB-002', projectId: 'kanban', status: 'todo', title: '排查启动慢的原因', description: '只排查和输出诊断报告，不要修改代码。' },
  ]
  data.nextNumber = 3
  if (options.projectPath) for (const task of data.tasks) task.targetBranch = 'main'
  await board.replace(0, data)

  const workerMock = createMockCodex(options.workerResponder ?? (() => '已完成代码修改，共修改 2 个文件并通过单测。'))
  const supervisorMock = createMockCodex(supervisorResponder, options.supervisorMockOptions)
  const codex = await CodexService.open(directory, board, workerMock.connect, { cooldownMs: 0, startIntervalMs: 0 })
  const supervisor = await SupervisorService.open(directory, board, { codex, connect: supervisorMock.connect, turnTimeoutMs: 5000, reviewCooldownMs: 0 })

  const startWorker = async (taskId: string, permission: CodexStart['permission'] = 'workspace-write') => {
    const task = board.snapshot().tasks.find((entry) => entry.id === taskId)!
    return codex.start(taskId, {
      operationId: randomUUID(),
      expectedVersion: task.version!,
      model: 'gpt-test-model',
      permission,
      approval: 'never',
      fullAccessConfirmed: false,
    })
  }

  const waitWorkerDone = async (taskId: string) => {
    for (let i = 0; i < 200; i++) {
      const run = codex.list(taskId)[0]
      if (run && ['completed', 'failed', 'interrupted'].includes(run.status)) return run
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.fail('Worker run did not complete in time')
  }

  return {
    directory,
    board,
    codex,
    supervisor,
    workerMock,
    supervisorMock,
    startWorker,
    waitWorkerDone,
    close: async () => {
      await supervisor.close()
      await codex.close()
      await board.close()
      await rm(directory, { recursive: true, force: true })
    },
  }
}

test('阶段四专用仓库流程：提案、交接排队、决定撤销、阻塞、删除还原及补证闭环', { skip: !process.env.KANBAN_FLOW_REPO }, async () => {
  const repository = process.env.KANBAN_FLOW_REPO!
  const git = promisify(execFile)
  const capture = async () => {
    const files: Array<[string, string]> = []
    const walk = async (relative = '') => {
      for (const entry of await readdir(join(repository, relative), { withFileTypes: true })) {
        if (entry.name === '.git') continue
        const path = join(relative, entry.name)
        if (entry.isDirectory()) await walk(path)
        else if (entry.isFile()) files.push([path, createHash('sha256').update(await readFile(join(repository, path))).digest('hex')])
      }
    }
    await walk()
    return {
      files: files.sort(([a], [b]) => a.localeCompare(b)),
      status: (await git('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', 'status', '--porcelain=v1', '-uall'], { cwd: repository, windowsHide: true })).stdout,
      head: (await git('git', ['rev-parse', 'HEAD'], { cwd: repository, windowsHide: true })).stdout,
      index: await readFile(join(repository, '.git', 'index')).then((value) => createHash('sha256').update(value).digest('hex')).catch((error) => { if (error.code === 'ENOENT') return null; throw error }),
    }
  }
  const before = await capture()
  let propose = true
  let reviewRound = 0
  const env = await setupEnv(({ developerInstructions, prompt }) => {
    if (developerInstructions?.includes('你是专职的「代码审查 Agent」')) {
      reviewRound++
      if (reviewRound === 2) throw new Error('模拟复审连接失败')
      if (reviewRound === 1) return JSON.stringify({ verdict: 'needs_evidence', summary: '需要调用链依据', findings: [], evidenceRequests: ['核对实际调用参数：静态片段不足，请补调用点及测试输出'] })
      if (reviewRound === 3) return JSON.stringify({ verdict: 'pass', summary: '补证后未发现问题', findings: [] })
      return JSON.stringify({ verdict: 'changes_requested', summary: '补证确认调用缺陷', findings: [{ severity: 'minor', file: 'src/slugify.mjs', line: '1', issue: '模拟参数遗漏', suggestion: '补参数', reason: '模拟调用缺参', impact: '模拟查询不全', verification: '人工核对调用点' }] })
    }
    if (propose) {
      propose = false
      return JSON.stringify({ reply: '强耦合工作保留阶段清单，独立诊断可单独建卡', proposals: [
        { kind: 'optimize_task', taskId: 'KB-002', summary: '明确交付边界', description: '仅消费基础接口；局部结果编辑待确认，不阻塞其他步骤。', checklist: ['核对查询入口', '记录独立验证依据'] },
        { kind: 'create_task', projectId: 'kanban', title: '独立诊断报告', summary: '可独立交付的诊断工作', description: '只输出诊断报告', checklist: ['提交诊断依据'] },
      ] })
    }
    return JSON.stringify({ reply: '保留人工决定及证据边界', actions: prompt.includes('review_completed') || prompt.includes('复审失败后尝试流转')
      ? [{ kind: 'move_task', taskId: 'KB-002', to: reviewRound === 4 ? 'todo' : 'in_acceptance', reason: '模拟依审查结论流转' }] : [] })
  }, { projectPath: repository })
  const save = async (taskId: string, coordination: NonNullable<ReturnType<typeof env.board.snapshot>['tasks'][number]['coordination']>) => {
    const task = env.board.snapshot().tasks.find((entry) => entry.id === taskId)!
    await handleUpdateCoordination({ store: env.board }, taskId, { operationId: randomUUID(), expectedVersion: task.version, coordination })
  }
  const context = () => { const board = env.board.snapshot(); return coordinationContext(board.tasks.find((task) => task.id === 'KB-002')!, board) }
  try {
    await env.supervisor.chat({ message: '阶段四拆卡建议' })
    await env.supervisor.waitIdle()
    const proposals = env.supervisor.snapshot().messages.flatMap((message) => message.proposals ?? [])
    assert.equal(proposals.length, 2)
    assert.equal(env.board.snapshot().tasks.length, 2, '提案没有自动建卡')
    await env.supervisor.applyProposal(proposals[0].id)
    await env.supervisor.applyProposal(proposals[1].id)
    assert.equal(env.board.snapshot().tasks.length, 3)
    const decision = { id: 'd1', topic: '查询参数', conclusion: '仅传业务编号', status: 'confirmed' as const }
    const blocker = { id: 'b1', kind: 'decision' as const, scope: 'step' as const, affectedWork: '结果编辑', reason: '空值规则待确认', owner: '业务负责人', resolution: '明确空值显示', status: 'open' as const }
    await save('KB-001', { group: '迁移', decisions: [decision] })
    await save('KB-002', { group: '迁移', dependencies: [{ taskId: 'KB-001', readyWhen: 'handoff', requirement: '可调用接口' }], blockers: [blocker] })
    const queued = await env.startWorker('KB-002', 'read-only')
    assert.equal(queued.status, 'queued')
    assert.equal(env.workerMock.calls.some((call) => call.method === 'turn/start'), false)
    await save('KB-001', { group: '迁移', decisions: [{ ...decision, conclusion: '最新确认：仅传 vtPatno' }], handoff: { ready: true, summary: '接口交付' } })
    const completed = await env.waitWorkerDone('KB-002')
    await env.supervisor.waitIdle()
    assert.equal(completed.status, 'completed')
    const input = env.workerMock.calls.find((call) => call.method === 'turn/start')!.params.input as Array<{ text: string }>
    assert.match(input[0].text, /最新确认：仅传 vtPatno/)
    assert.match(input[0].text, /仅限步骤，不阻塞整卡/)
    const starts = env.workerMock.calls.filter((call) => call.method === 'turn/start').length
    await save('KB-001', { group: '迁移', decisions: [{ ...decision, status: 'withdrawn' }], handoff: { ready: false, summary: '待重新确认' } })
    assert.equal(context().dependencies[0].satisfied, false)
    assert.match(context().decisions[0].status, /withdrawn/)
    await env.board.mutate(undefined, (board) => {
      const source = board.tasks.find((task) => task.id === 'KB-001')!
      board.tasks = board.tasks.filter((task) => task.id !== source.id)
      board.trashedTasks = [{ ...source, trashedAt: Date.now() }]
    })
    assert.match(context().dependencies[0].reason, /垃圾箱/)
    await env.board.mutate(undefined, (board) => {
      const { trashedAt: _trashedAt, ...source } = board.trashedTasks![0]
      board.tasks.push(source); board.trashedTasks = []
    })
    await save('KB-001', { group: '迁移', handoff: { ready: true, summary: '重新确认交付' } })
    await save('KB-002', { ...env.board.snapshot().tasks.find((task) => task.id === 'KB-002')!.coordination, blockers: [{ ...blocker, scope: 'task' }] })
    assert.match(context().startBlockers[0], /空值规则/)
    await save('KB-002', { ...env.board.snapshot().tasks.find((task) => task.id === 'KB-002')!.coordination, blockers: [{ ...blocker, status: 'resolved' }] })
    assert.deepEqual(context().startBlockers, [])
    assert.equal(env.workerMock.calls.filter((call) => call.method === 'turn/start').length, starts, '保存就绪不产生新执行')
    await env.board.mutate(undefined, (board) => { board.tasks.find((task) => task.id === 'KB-002')!.status = 'in_review' })
    for (const expected of ['needs_evidence', undefined, 'pass', 'changes_requested']) {
      if (expected === 'pass' || expected === 'changes_requested') await env.board.mutate(undefined, (board) => {
        const task = board.tasks.find((entry) => entry.id === 'KB-002')!
        task.status = 'in_review'
        task.activity.push({ id: randomUUID(), kind: 'comment', text: '人工补充调用点与测试输出（模拟依据）', createdAt: Date.now() })
      })
      await env.supervisor.startCodeReview('KB-002')
      await env.supervisor.waitIdle()
      const latest = env.supervisor.listReviews('KB-002')[0]
      assert.equal(latest.report?.verdict, expected)
      assert.equal(latest.status, expected ? 'completed' : 'failed')
      if (!expected) {
        await env.supervisor.chat({ message: '复审失败后尝试流转', taskId: 'KB-002' })
        await env.supervisor.waitIdle()
      }
      assert.equal(env.board.snapshot().tasks.find((task) => task.id === 'KB-002')!.status, expected === 'pass' ? 'in_acceptance' : expected === 'changes_requested' ? 'todo' : 'in_review')
    }
    assert.equal(env.supervisor.snapshot().reworkCounts['KB-002'], 1, '只按有效缺陷结论计返工')
    assert.deepEqual(await capture(), before, '专用仓库文件、索引及 HEAD 未改变')
  } finally { await env.close() }
})

test('extractJsonObject 支持 fenced JSON、纯 JSON 与前后夹杂文字', () => {
  assert.deepEqual(extractJsonObject('```json\n{"reply":"ok"}\n```'), { reply: 'ok' })
  assert.deepEqual(extractJsonObject('{"reply":"plain"}'), { reply: 'plain' })
  assert.deepEqual(extractJsonObject('说明文字 {"reply":"wrapped","actions":[]} 结尾'), { reply: 'wrapped', actions: [] })
  assert.equal(extractJsonObject('没有 JSON 内容'), undefined)
})

test('主管写盘失败保留原快照，后续并发配置更新不丢失', async () => {
  const env = await setupEnv(() => JSON.stringify({ reply: 'ok' }))
  try {
    const statePath = join(env.directory, 'supervisor', 'state.json')
    await mkdir(statePath)
    const before = env.supervisor.snapshot()
    await assert.rejects(env.supervisor.updateConfig({ enabled: false }))
    assert.deepEqual(env.supervisor.snapshot(), before)
    await assert.rejects(env.supervisor.chat({ message: '不应进入内存的消息' }))
    assert.deepEqual(env.supervisor.snapshot(), before)
    await rm(statePath, { recursive: true })
    await Promise.all([
      env.supervisor.updateConfig({ enabled: false }),
      env.supervisor.updateConfig({ maxReworkCycles: 4 }),
    ])
    const after = env.supervisor.snapshot()
    assert.equal(after.config.enabled, false)
    assert.equal(after.config.maxReworkCycles, 4)
    const disk = JSON.parse(await readFile(statePath, 'utf8'))
    assert.deepEqual(disk.config, after.config)
    assert.deepEqual(disk.messages, before.messages)
  } finally { await env.close() }
})

test('对话初次保存尚未完成时阻止重置和重启，失败后释放门禁', async () => {
  const env = await setupEnv(() => JSON.stringify({ reply: '正常回复' }))
  try {
    const chatting = env.supervisor.chat({ message: '正在保存的消息' })
    await assert.rejects(env.supervisor.reset({ clearMessages: true }), /稍后再重置/)
    assert.throws(() => env.supervisor.prepareRestart(), /稍候完成后再重启/)
    await chatting
    await env.supervisor.waitIdle()
    assert.ok(env.supervisor.snapshot().messages.some((entry) => entry.text === '正在保存的消息'))
    await env.supervisor.reset({ clearMessages: true })
    assert.deepEqual(env.supervisor.snapshot().messages, [])
    const statePath = join(env.directory, 'supervisor', 'state.json')
    await rm(statePath)
    await mkdir(statePath)
    await assert.rejects(env.supervisor.chat({ message: '写盘失败' }))
    await rm(statePath, { recursive: true })
    await assert.doesNotReject(env.supervisor.reset())
  } finally { await env.close() }
})

test('提案建卡成功但主管保存失败时重试不重复建卡，恢复已应用任务 ID', async () => {
  const env = await setupEnv(() => JSON.stringify({ reply: '建议建卡', proposals: [{
    kind: 'create_task', summary: '补充测试任务', title: '补充测试', projectId: 'kanban', description: '测试说明',
  }] }))
  try {
    await env.supervisor.chat({ message: '给一个建卡提案' })
    await env.supervisor.waitIdle()
    const proposal = env.supervisor.snapshot().messages.flatMap((entry) => entry.proposals ?? [])[0]
    assert.ok(proposal)
    const before = env.board.snapshot().tasks.length
    const statePath = join(env.directory, 'supervisor', 'state.json')
    const original = await readFile(statePath)
    await rm(statePath)
    await mkdir(statePath)
    await assert.rejects(env.supervisor.applyProposal(proposal.id))
    assert.equal(env.board.snapshot().tasks.length, before + 1)
    assert.equal(env.supervisor.snapshot().messages.flatMap((entry) => entry.proposals ?? [])[0].status, 'pending')
    await rm(statePath, { recursive: true })
    await writeFile(statePath, original)
    const applied = await env.supervisor.applyProposal(proposal.id)
    assert.equal(env.board.snapshot().tasks.length, before + 1)
    const saved = applied.state.messages.flatMap((entry) => entry.proposals ?? [])[0]
    assert.equal(saved.status, 'applied')
    assert.equal(saved.appliedTaskId, applied.board.tasks.find((entry) => entry.title === '补充测试')!.id)
  } finally { await env.close() }
})

test('自定义主管提示词兼容旧配置，并发追加和重启后保持内容且不触发对话', async () => {
  const env = await setupEnv(() => JSON.stringify({ reply: '保留原有对话' }))
  let reopened: SupervisorService | undefined
  try {
    await env.supervisor.chat({ message: '原有消息' })
    await env.supervisor.waitIdle()
    await env.supervisor.updateConfig({ enabled: false, maxReworkCycles: 4 })
    const original = env.supervisor.snapshot()
    await env.supervisor.close()
    const path = join(env.directory, 'supervisor', 'state.json')
    const legacy = JSON.parse(await readFile(path, 'utf8'))
    delete legacy.config.promptShortcuts
    await writeFile(path, JSON.stringify(legacy))

    reopened = await SupervisorService.open(env.directory, env.board, { connect: env.supervisorMock.connect })
    assert.deepEqual(reopened.snapshot().config.promptShortcuts, [])
    const callsBefore = env.supervisorMock.calls.length
    const prompt = '  请汇总当前项目\n\n- 列出阻塞事项\n'
    await Promise.all([
      reopened.updateConfig({ addPromptShortcut: { title: '  进展汇报  ', prompt } }),
      reopened.updateConfig({ addPromptShortcut: { title: '验收检查', prompt: '请检查验收清单。' } }),
    ])
    const saved = reopened.snapshot()
    assert.equal(saved.config.promptShortcuts.length, 2)
    assert.equal(saved.config.promptShortcuts[0].title, '进展汇报')
    assert.equal(saved.config.promptShortcuts[0].prompt, prompt)
    assert.notEqual(saved.config.promptShortcuts[0].id, saved.config.promptShortcuts[1].id)
    assert.equal(saved.config.enabled, false)
    assert.equal(saved.config.maxReworkCycles, 4)
    assert.deepEqual(saved.messages, JSON.parse(JSON.stringify(original.messages)))
    assert.equal(saved.threadId, original.threadId)
    assert.equal(env.supervisorMock.calls.length, callsBefore)
    await reopened.close()
    reopened = await SupervisorService.open(env.directory, env.board, { connect: env.supervisorMock.connect })
    assert.deepEqual(reopened.snapshot(), saved)

    for (const shortcut of [
      { title: ' ', prompt: '内容' },
      { title: '标题', prompt: '\n ' },
      { title: '长'.repeat(MAX_SUPERVISOR_PROMPT_TITLE + 1), prompt: '内容' },
      { title: '标题', prompt: '长'.repeat(MAX_SUPERVISOR_PROMPT_LENGTH + 1) },
      { title: '标题', prompt: '内容', unexpected: true },
    ]) {
      await assert.rejects(reopened.updateConfig({ addPromptShortcut: shortcut }), { status: 400, code: 'supervisor_config' })
    }
    assert.deepEqual(reopened.snapshot(), saved)

    await reopened.updateConfig({ addPromptShortcut: { title: '标'.repeat(MAX_SUPERVISOR_PROMPT_TITLE), prompt: '第三个提示词' } })
    const attempts = await Promise.allSettled([
      reopened.updateConfig({ addPromptShortcut: { title: '第四个甲', prompt: '第四个提示词' } }),
      reopened.updateConfig({ addPromptShortcut: { title: '第四个乙', prompt: '并发新增' } }),
    ])
    assert.equal(attempts.filter((entry) => entry.status === 'fulfilled').length, 1)
    const rejected = attempts.find((entry) => entry.status === 'rejected') as PromiseRejectedResult
    assert.equal(rejected.reason.code, 'supervisor_prompt_limit')
    const full = reopened.snapshot()
    assert.equal(full.config.promptShortcuts.length, MAX_SUPERVISOR_PROMPT_SHORTCUTS)
    await assert.rejects(reopened.updateConfig({ enabled: true, addPromptShortcut: { title: '第五个', prompt: '不应保存' } }), { code: 'supervisor_prompt_limit' })
    assert.deepEqual(reopened.snapshot(), full)

    const removedId = full.config.promptShortcuts[0].id
    const removed = await reopened.updateConfig({ removePromptShortcutId: removedId })
    assert.equal(removed.config.promptShortcuts.length, MAX_SUPERVISOR_PROMPT_SHORTCUTS - 1)
    assert.ok(!removed.config.promptShortcuts.some((entry) => entry.id === removedId))
    assert.deepEqual(removed.messages, full.messages)
    assert.equal(env.supervisorMock.calls.length, callsBefore)
    await assert.rejects(reopened.updateConfig({ removePromptShortcutId: removedId }), { code: 'supervisor_prompt_not_found' })
    await assert.rejects(reopened.updateConfig({ removePromptShortcutId: 'invalid' }), { code: 'supervisor_config' })
    const replaced = await reopened.updateConfig({ addPromptShortcut: { title: '删除后新增', prompt: '新提示词' } })
    assert.equal(replaced.config.promptShortcuts.length, MAX_SUPERVISOR_PROMPT_SHORTCUTS)
    await reopened.close()
    reopened = await SupervisorService.open(env.directory, env.board, { connect: env.supervisorMock.connect })
    assert.deepEqual(reopened.snapshot(), replaced)
  } finally {
    await reopened?.close()
    await env.close()
  }
})

test('执行完成后自动唤醒主管：代码改动进待审查，调研无改动跳过代码审查直进待验收并给出拆卡提案', async () => {
  const env = await setupEnv(({ prompt }) => {
    if (prompt.includes('任务：KB-001')) {
      return JSON.stringify({
        reply: 'KB-001 已完成代码修改，已自动移至待审查。',
        needsAttention: true,
        actions: [{ kind: 'move_task', taskId: 'KB-001', to: 'in_review', reason: '已完成代码改动并完成验证' }],
        proposals: [],
      })
    }
    return JSON.stringify({
      reply: 'KB-002 为只读排查任务且报告完整，已跳过代码审查直接移至待验收，并建议将发现的问题拆成修复任务。',
      needsAttention: true,
      actions: [{ kind: 'move_task', taskId: 'KB-002', to: 'in_acceptance', reason: '纯排查无代码改动，报告完整' }],
      proposals: [{
        kind: 'create_task',
        projectId: 'kanban',
        summary: '拆分排查出的冷启动缓存缺失问题',
        title: '优化启动配置读取缓存',
        description: '减少启动时重复同步读取配置文件。',
        targetStatus: 'todo',
        urgency: 'urgent',
        checklist: ['冷启动耗时下降 30%'],
      }],
    })
  })
  try {
    await env.startWorker('KB-001', 'workspace-write')
    await env.waitWorkerDone('KB-001')
    await env.supervisor.waitIdle()

    const kb1 = env.board.snapshot().tasks.find((t) => t.id === 'KB-001')!
    assert.equal(kb1.status, 'in_review')
    const moveEvent1 = kb1.activity.find((e) => e.kind === 'status' && e.source?.id === 'supervisor')
    assert.ok(moveEvent1)
    assert.match(moveEvent1.text, /主管将任务从「进行中」移至「待审查」/)

    await env.startWorker('KB-002', 'read-only')
    await env.waitWorkerDone('KB-002')
    await env.supervisor.waitIdle()

    const kb2 = env.board.snapshot().tasks.find((t) => t.id === 'KB-002')!
    assert.equal(kb2.status, 'in_acceptance')

    const state = env.supervisor.snapshot()
    assert.equal(state.unreadCount, 2)
    assert.ok(state.threadId)
    // 第二轮自动复用了持久线程（thread/resume）
    assert.ok(env.supervisorMock.calls.some((call) => call.method === 'thread/resume'))
    const proposal = state.messages.flatMap((m) => m.proposals ?? []).find((p) => p.kind === 'create_task')!
    assert.equal(proposal.status, 'pending')

    // 人工一键采纳拆卡提案
    const applied = await env.supervisor.applyProposal(proposal.id)
    const created = applied.board.tasks.find((t) => t.title === '优化启动配置读取缓存')
    assert.ok(created)
    assert.equal(created.status, 'todo')
    assert.equal(created.urgency, 'urgent')
    assert.equal(created.checklist.length, 1)
  } finally {
    await env.close()
  }
})

test('主管安全边界：严禁移至 done，严禁越权审批，提案未采纳不改原任务描述', async () => {
  const env = await setupEnv(() => JSON.stringify({
    reply: '尝试越权并给出优化建议',
    actions: [{ kind: 'move_task', taskId: 'KB-001', to: 'done', reason: '试图直接完成' }],
    proposals: [{
      kind: 'optimize_task',
      taskId: 'KB-001',
      summary: '细化登录校验需求与验收项',
      description: '优化后的清晰需求描述',
      checklist: ['空密码返回 400', '错误超过 5 次锁定'],
    }],
  }), { supervisorMockOptions: { injectApprovalRequest: true } })

  try {
    await env.supervisor.chat({ message: '请帮我优化 KB-001', taskId: 'KB-001' })
    await env.supervisor.waitIdle()

    // 任何审批请求一律被拒绝
    assert.deepEqual(env.supervisorMock.rejectedRequests, [999])
    // 非法 to: 'done' 被 Zod 拒绝，不会把卡片移到 done
    const kb1 = env.board.snapshot().tasks.find((t) => t.id === 'KB-001')!
    assert.equal(kb1.status, 'todo')
    assert.equal(kb1.description, '请修改服务端登录校验逻辑并补充测试。')
  } finally {
    await env.close()
  }
})

test('主管优化提案采纳与忽略流程正确，且线程 resume 失败时自动回退新建线程', async () => {
  const env = await setupEnv(({ prompt }) => {
    if (prompt.includes('优化 KB-001')) {
      return JSON.stringify({
        reply: '已为 KB-001 生成优化提案，点击采纳后生效。',
        actions: [],
        proposals: [{
          kind: 'optimize_task',
          taskId: 'KB-001',
          summary: '补充验收清单',
          description: '细化后的登录校验规范',
          checklist: ['校验空值', '校验签名'],
        }],
      })
    }
    return JSON.stringify({ reply: '已记录第二轮对话。', actions: [], proposals: [] })
  }, { supervisorMockOptions: { failResumeOnce: true } })

  try {
    await env.supervisor.chat({ message: '请优化 KB-001 的描述', taskId: 'KB-001' })
    await env.supervisor.waitIdle()
    const firstThread = env.supervisor.snapshot().threadId
    assert.ok(firstThread)

    const proposal = env.supervisor.snapshot().messages.flatMap((m) => m.proposals ?? [])[0]!
    assert.equal(proposal.kind, 'optimize_task')
    const { board } = await env.supervisor.applyProposal(proposal.id)
    const kb1 = board.tasks.find((t) => t.id === 'KB-001')!
    assert.equal(kb1.description, '细化后的登录校验规范')
    assert.deepEqual(kb1.checklist.map((i) => i.text), ['校验空值', '校验签名'])

    // 第二轮 resume 模拟失败后自动回退到 thread/start
    await env.supervisor.chat({ message: '汇报当前进度' })
    await env.supervisor.waitIdle()
    assert.notEqual(env.supervisor.snapshot().threadId, firstThread)
  } finally {
    await env.close()
  }
})

test('专职代码审查 Agent 只做审查，有问题时由主管退回进行中并转述意见且不自动返工；通过时由主管移至待验收', async () => {
  let reviewRound = 0
  const env = await setupEnv(({ prompt, developerInstructions }) => {
    // 识别专职代码审查 Agent 提示词
    if (developerInstructions?.includes('你是专职的「代码审查 Agent」')) {
      reviewRound++
      if (reviewRound === 1) {
        return JSON.stringify({
          verdict: 'changes_requested',
          summary: '发现 1 项空指针边界问题需要修复。',
          findings: [{
            severity: 'blocker',
            file: 'server/auth.ts',
            line: '42',
            issue: 'token 为空字符串时未拦截',
            suggestion: '在入口增加 trim 非空校验并返回 401',
            reason: '空 token 仍进入登录逻辑，入口未检查空字符串。',
            impact: '未认证请求可能通过校验。',
            verification: '建议人工使用空 token 请求登录入口，确认返回 401；本轮未执行。',
          }],
        })
      }
      return JSON.stringify({
        verdict: 'pass',
        summary: '边界问题已修复，实现清晰无阻塞问题。',
        findings: [],
        verificationNotes: '单测覆盖完整',
      })
    }

    // 识别主管处理审查结果
    if (prompt.includes('专职代码审查 Agent 已完成审查')) {
      if (prompt.includes('"verdict": "changes_requested"')) {
        return JSON.stringify({
          reply: '代码审查发现 1 项阻塞问题，已退回「待办」排队并整理返工清单，请确认后手动继续执行。',
          needsAttention: true,
          actions: [
            { kind: 'move_task', taskId: 'KB-001', to: 'todo', reason: '审查发现 1 项阻塞问题需退回待办排队修改' },
            { kind: 'comment', taskId: 'KB-001', text: '【主管转述返工清单】\n1. [阻塞] server/auth.ts:42 token 为空字符串时未拦截，请补充 trim 非空校验并返回 401。' },
          ],
          proposals: [],
        })
      }
      return JSON.stringify({
        reply: '代码审查已通过，已推进至「待验收」，请你最终验收。',
        needsAttention: true,
        actions: [
          { kind: 'move_task', taskId: 'KB-001', to: 'in_acceptance', reason: '专职代码审查通过' },
          { kind: 'comment', taskId: 'KB-001', text: '【主管汇总】代码审查已通过，建议人工验收登录边界行为。' },
        ],
        proposals: [],
      })
    }

    return JSON.stringify({ reply: '收到', actions: [], proposals: [] })
  })

  try {
    // 先把 KB-001 放到 in_review
    await env.board.mutate(undefined, (draft) => {
      draft.tasks.find((t) => t.id === 'KB-001')!.status = 'in_review'
    })

    // 第一轮审查：有问题 → 主管退回 todo（待办排队）+ 转述意见 + 不自动启动 worker
    const r1 = await env.supervisor.startCodeReview('KB-001')
    assert.equal(r1.status, 'queued')
    await env.supervisor.waitIdle()

    const kb1AfterReject = env.board.snapshot().tasks.find((t) => t.id === 'KB-001')!
    assert.equal(kb1AfterReject.status, 'todo')
    assert.ok(kb1AfterReject.activity.some((e) => e.kind === 'review' && e.source?.id === 'supervisor' && e.text.includes('返工清单')))
    assert.equal(env.supervisor.snapshot().reworkCounts['KB-001'], 1)
    // 绝不自动启动执行 Agent 返工
    assert.equal(env.codex.list('KB-001').length, 0)

    const rejectedReview = env.supervisor.listReviews('KB-001')[0]!
    assert.ok(rejectedReview.reportPath)
    const markdown = await readFile(rejectedReview.reportPath, 'utf8')
    assert.match(markdown, /## \[P0\]/)
    assert.match(markdown, /原因：空 token/)
    assert.match(markdown, /影响：未认证/)
    assert.match(markdown, /建议验证：/)
    assert.match(markdown, /## 审查限制/)
    assert.equal(env.supervisorMock.calls.find((call) => call.method === 'thread/start')?.params.ephemeral, true)

    // 模拟人工重新提交到 in_review 后再次审查通过
    await env.board.mutate(undefined, (draft) => {
      draft.tasks.find((t) => t.id === 'KB-001')!.status = 'in_review'
    })
    await env.supervisor.startCodeReview('KB-001')
    await env.supervisor.waitIdle()

    const kb1AfterPass = env.board.snapshot().tasks.find((t) => t.id === 'KB-001')!
    assert.equal(kb1AfterPass.status, 'in_acceptance')
    assert.equal(env.supervisor.snapshot().reworkCounts['KB-001'], undefined)
    assert.equal(env.supervisor.listReviews('KB-001').length, 2)
    assert.equal(env.supervisor.listReviews('KB-001')[0].report?.verdict, 'pass')
  } finally {
    await env.close()
  }
})

for (const verdict of ['needs_evidence', 'changes_requested'] as const) {
  test(`证据不足保留审查、不返工也不通过，兼容空 findings 的 ${verdict} 并约束主管移卡`, async () => {
    const env = await setupEnv(({ developerInstructions }) => {
      if (developerInstructions?.includes('你是专职的「代码审查 Agent」')) return JSON.stringify({
        verdict, summary: '未确认代码缺陷，但无法确认查询调用链覆盖', findings: [],
        evidenceRequests: ['请提供当前查询入口与字段映射；也可直接指出源码位置'], limitations: '本轮未运行程序',
      })
      return JSON.stringify({ reply: '记录覆盖缺口', actions: [
        { kind: 'move_task', taskId: 'KB-001', to: 'todo', reason: '错误地把缺口当返工' },
        { kind: 'move_task', taskId: 'KB-001', to: 'in_acceptance', reason: '错误地把无缺陷当通过' },
        { kind: 'comment', taskId: 'KB-001', text: '补充查询入口依据后复审，无已确认代码缺陷。' },
      ] })
    })
    try {
      await env.board.mutate(undefined, (b) => { b.tasks[0].status = 'in_review' })
      await env.supervisor.startCodeReview('KB-001')
      await env.supervisor.waitIdle()
      const report = env.supervisor.listReviews('KB-001')[0]
      assert.equal(report.report?.verdict, 'needs_evidence')
      assert.match(report.report!.evidenceRequests![0], /字段映射/)
      assert.equal(env.board.snapshot().tasks[0].status, 'in_review')
      assert.equal(env.supervisor.snapshot().reworkCounts['KB-001'], undefined)
      assert.ok(env.supervisor.snapshot().messages.some((m) => m.text.includes('未执行移卡建议')))
      assert.equal(env.codex.list('KB-001').length, 0)
      assert.ok(env.board.snapshot().tasks[0].activity.some((e) => e.text.includes('无已确认代码缺陷')))
      assert.match(await readFile(report.reportPath!, 'utf8'), /字段映射/)
      await env.supervisor.chat({ message: '汇报最新情况', taskId: 'KB-001' })
      await env.supervisor.waitIdle()
      assert.equal(env.board.snapshot().tasks[0].status, 'in_review')
    } finally { await env.close() }
  })
}

for (const phase of ['queued', 'running', 'failed', 'stale_pass'] as const) {
  test(`复审 ${phase} 不解除待补证据门禁，新有效结论才能继续流转`, { timeout: 10_000 }, async () => {
    let reviewCount = 0
    let moveTo: 'todo' | 'in_acceptance' | undefined
    let releaseReview: (() => void) | undefined
    let markReviewStarted!: () => void
    const reviewStarted = new Promise<void>((resolve) => { markReviewStarted = resolve })
    const env = await setupEnv(async ({ developerInstructions }) => {
      if (developerInstructions?.includes('你是专职的「代码审查 Agent」')) {
        reviewCount++
        if (reviewCount === 1) return JSON.stringify({ verdict: 'needs_evidence', summary: '调用链待补证据', findings: [] })
        if (reviewCount === 2) {
          if (phase === 'failed') return '模拟复审输出格式错误'
          if (phase === 'stale_pass') await env.board.mutate(undefined, (b) => { b.tasks[0].description += '人工追加要求' })
          else await new Promise<void>((resolve) => { releaseReview = resolve; markReviewStarted() })
        }
        return JSON.stringify({ verdict: 'pass', summary: '已核对调用链', findings: [] })
      }
      return JSON.stringify({ reply: `协调结果 ${moveTo ?? '初审'}`, actions: moveTo
        ? [{ kind: 'move_task', taskId: 'KB-001', to: moveTo, reason: '尝试根据审查结论流转' }] : [] })
    })
    try {
      await env.board.mutate(undefined, (b) => { b.tasks[0].status = 'in_review' })
      await env.supervisor.startCodeReview('KB-001')
      await env.supervisor.waitIdle()
      if (phase === 'queued') {
        await env.supervisor.startCodeReview('KB-002')
        await reviewStarted
      }
      await env.supervisor.startCodeReview('KB-001')
      if (phase === 'running') await reviewStarted
      if (phase === 'failed' || phase === 'stale_pass') await env.supervisor.waitIdle()
      const latest = env.supervisor.listReviews('KB-001')[0]
      assert.equal(latest.status, phase === 'stale_pass' ? 'completed' : phase)
      for (const target of ['todo', 'in_acceptance'] as const) {
        moveTo = target
        await env.supervisor.chat({ message: `尝试移至 ${target}`, taskId: 'KB-001' })
        for (let i = 0; i < 200; i++) {
          if (env.supervisor.snapshot().messages.some((m) => m.role === 'supervisor' && m.trigger === 'chat' && m.text.startsWith(`协调结果 ${target}`))) break
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
        assert.ok(env.supervisor.snapshot().messages.some((m) => m.role === 'supervisor' && m.trigger === 'chat' && m.text.startsWith(`协调结果 ${target}`)))
        assert.equal(env.board.snapshot().tasks[0].status, 'in_review')
        assert.equal(env.supervisor.snapshot().reworkCounts['KB-001'], undefined)
      }
      releaseReview?.()
      await env.supervisor.waitIdle()
      if (phase === 'failed' || phase === 'stale_pass') {
        await env.supervisor.startCodeReview('KB-001')
        await env.supervisor.waitIdle()
      }
      assert.equal(env.supervisor.listReviews('KB-001')[0].report?.verdict, 'pass')
      assert.equal(env.board.snapshot().tasks[0].status, 'in_acceptance')
    } finally { releaseReview?.(); await env.close() }
  })
}

for (const action of ['comment', 'move_task'] as const) {
  test(`主管同轮 ${action} 不会使新交接提案立即过期`, async () => {
    const env = await setupEnv(() => JSON.stringify({ reply: '记录情况并建议补充交接',
      actions: [action === 'comment'
        ? { kind: action, taskId: 'KB-001', text: '本轮协调说明' }
        : { kind: action, taskId: 'KB-001', to: 'todo', reason: '暂停当前执行' }],
      proposals: [{ kind: 'optimize_task', taskId: 'KB-001', summary: '补充任务组', coordination: { group: '业务迁移' } }],
    }))
    try {
      await env.board.mutate(undefined, (b) => { b.tasks[0].status = 'in_progress' })
      await env.supervisor.chat({ message: '记录情况并完善交接', taskId: 'KB-001' })
      await env.supervisor.waitIdle()
      const proposal = env.supervisor.snapshot().messages.flatMap((m) => m.proposals ?? [])[0]
      assert.ok(proposal)
      assert.equal(proposal.coordinationTaskVersion, env.board.snapshot().tasks[0].version)
      await env.supervisor.applyProposal(proposal.id)
      assert.equal(env.board.snapshot().tasks[0].coordination?.group, '业务迁移')
    } finally { await env.close() }
  })
}

for (const field of ['title', 'description', 'checklist'] as const) {
  test(`纯 ${field} 提案基于任务版本，拒绝覆盖推理期间及生成后的人工修改`, async () => {
    let editDuringReasoning = false
    let edited: Promise<unknown> | undefined
    const patch = field === 'checklist' ? ['主管旧清单'] : '主管旧建议'
    const env = await setupEnv(() => {
      if (editDuringReasoning) edited = env.board.mutate(undefined, (b) => { b.tasks[0].description = '推理期间人工新需求' })
      return JSON.stringify({ reply: '建议优化', actions: [{ kind: 'comment', taskId: 'KB-001', text: '本轮说明' }],
        proposals: [{ kind: 'optimize_task', taskId: 'KB-001', summary: '完善需求', [field]: patch }] })
    })
    const propose = async () => {
      await env.supervisor.chat({ message: '优化需求', taskId: 'KB-001' })
      await env.supervisor.waitIdle()
      return env.supervisor.snapshot().messages.flatMap((m) => m.proposals ?? []).findLast((p) => p.status === 'pending')!
    }
    try {
      const fresh = await propose()
      assert.equal(fresh.taskVersion, env.board.snapshot().tasks[0].version)
      await env.supervisor.applyProposal(fresh.id)
      const after = await propose()
      await env.board.mutate(undefined, (b) => { b.tasks[0].description = '提案后人工新需求' })
      const latest = env.board.snapshot()
      await assert.rejects(env.supervisor.applyProposal(after.id), /任务已更新/)
      assert.deepEqual(env.board.snapshot(), latest)
      editDuringReasoning = true
      const stale = await propose()
      await edited
      await assert.rejects(env.supervisor.applyProposal(stale.id), /任务已更新/)
      assert.equal(env.board.snapshot().tasks[0].description, '推理期间人工新需求')
    } finally { await env.close() }
  })
}

test('重启保留提案版本；无版本历史正文提案拒绝应用，旧交接版本仍可用', async () => {
  const env = await setupEnv(() => JSON.stringify({ reply: '建议', proposals: [
    { kind: 'optimize_task', taskId: 'KB-001', summary: '正文', description: '旧正文' },
    { kind: 'optimize_task', taskId: 'KB-002', summary: '交接', coordination: { group: '迁移' } },
  ] }))
  let reopened: SupervisorService | undefined
  try {
    await env.supervisor.chat({ message: '完善需求' })
    await env.supervisor.waitIdle()
    await env.supervisor.close()
    const path = join(env.directory, 'supervisor', 'state.json')
    const state = JSON.parse(await readFile(path, 'utf8'))
    const proposals = state.messages.flatMap((m: any) => m.proposals ?? [])
    assert.equal(proposals[0].taskVersion, env.board.snapshot().tasks[0].version)
    for (const proposal of proposals) delete proposal.taskVersion
    await writeFile(path, JSON.stringify(state))
    reopened = await SupervisorService.open(env.directory, env.board, { connect: env.supervisorMock.connect })
    await assert.rejects(reopened.applyProposal(proposals[0].id), /缺少版本依据/)
    await reopened.applyProposal(proposals[1].id)
    assert.equal(env.board.snapshot().tasks[1].coordination?.group, '迁移')
  } finally { await reopened?.close(); await env.close() }
})

test('同轮动作提交后人工再更新决定，提案仍须拒绝覆盖', async () => {
  const env = await setupEnv(() => JSON.stringify({ reply: '记录情况并建议任务组',
    actions: [{ kind: 'comment', taskId: 'KB-001', text: '触发本轮动作后的人工更新' }],
    proposals: [{ kind: 'optimize_task', taskId: 'KB-001', summary: '任务组建议', coordination: { group: '业务迁移' } }],
  }))
  let changed: Promise<unknown> | undefined
  const unsubscribe = env.board.onMutated((_previous, board) => {
    if (changed || !board.tasks[0].activity.some((event) => event.text === '触发本轮动作后的人工更新')) return
    changed = env.board.mutate(undefined, (draft) => {
      draft.tasks[0].coordination = { decisions: [{ id: 'C1', topic: '查询字段', conclusion: '人工最新字段规则', status: 'confirmed' }] }
    })
  })
  try {
    await env.supervisor.chat({ message: '记录并完善交接', taskId: 'KB-001' })
    await env.supervisor.waitIdle()
    assert.ok(changed)
    await changed
    const proposal = env.supervisor.snapshot().messages.flatMap((m) => m.proposals ?? [])[0]
    assert.ok(proposal)
    await assert.rejects(env.supervisor.applyProposal(proposal.id), /任务已更新/)
    assert.equal(env.board.snapshot().tasks[0].coordination?.decisions?.[0].conclusion, '人工最新字段规则')
  } finally { unsubscribe(); await env.close() }
})

test('补证后形成新的有效代码缺陷结论，允许退回返工', async () => {
  let reviewCount = 0
  const env = await setupEnv(({ developerInstructions }) => {
    if (developerInstructions?.includes('你是专职的「代码审查 Agent」')) return JSON.stringify(++reviewCount === 1
      ? { verdict: 'needs_evidence', summary: '调用链待补证据', findings: [] }
      : { verdict: 'changes_requested', summary: '已找到参数遗漏', findings: [{ severity: 'minor', file: 'src/App.tsx', line: '1',
        issue: '参数遗漏', suggestion: '补全参数', reason: '调用缺少必要参数', impact: '查询条件不完整', verification: '核对调用入参' }] })
    return JSON.stringify({ reply: '按有效结论流转', actions: reviewCount > 1
      ? [{ kind: 'move_task', taskId: 'KB-001', to: 'todo', reason: '已确认参数遗漏' }] : [] })
  })
  try {
    await env.board.mutate(undefined, (b) => { b.tasks[0].status = 'in_review' })
    await env.supervisor.startCodeReview('KB-001')
    await env.supervisor.waitIdle()
    assert.equal(env.board.snapshot().tasks[0].status, 'in_review')
    await env.supervisor.startCodeReview('KB-001')
    await env.supervisor.waitIdle()
    assert.equal(env.board.snapshot().tasks[0].status, 'todo')
    assert.equal(env.supervisor.snapshot().reworkCounts['KB-001'], 1)
  } finally { await env.close() }
})

test('交接提案须人工采纳，局部优化保留原决定；过期提案和循环依赖不能覆盖新记录', async () => {
  let nextCoordination: Record<string, unknown> = { group: '质控迁移' }
  const env = await setupEnv(() => JSON.stringify({ reply: '建议合并关联规则为阶段清单', proposals: [
    { kind: 'optimize_task', taskId: 'KB-001', summary: '补充交接关系', coordination: nextCoordination },
  ] }))
  const propose = async () => {
    await env.supervisor.chat({ message: '改进这张卡的交接', taskId: 'KB-001' })
    await env.supervisor.waitIdle()
    return env.supervisor.snapshot().messages.flatMap((m) => m.proposals ?? []).findLast((p) => p.status === 'pending')!
  }
  try {
    const original = [{ id: 'C4', topic: '查询字段', conclusion: '仅传 vtPatno', status: 'confirmed' as const }]
    await env.board.mutate(undefined, (b) => { b.tasks[0].coordination = { decisions: original } })
    const first = await propose()
    assert.equal(env.board.snapshot().tasks[0].coordination?.group, undefined)
    assert.deepEqual(first.coordination, { group: '质控迁移' })
    await env.supervisor.applyProposal(first.id)
    assert.deepEqual(env.board.snapshot().tasks[0].coordination, { group: '质控迁移', decisions: original })
    const stale = await propose()
    await env.board.mutate(undefined, (b) => { b.tasks[0].coordination!.decisions![0].conclusion = '人工作出新的字段决定' })
    await assert.rejects(env.supervisor.applyProposal(stale.id), /任务已更新/)
    nextCoordination = { dependencies: [{ taskId: 'KB-002', readyWhen: 'handoff', requirement: '界面' }] }
    await env.board.mutate(undefined, (b) => { b.tasks[1].coordination = { dependencies: [{ taskId: 'KB-001', readyWhen: 'handoff', requirement: '接口' }] } })
    const cycle = await propose()
    await assert.rejects(env.supervisor.applyProposal(cycle.id), (e: any) => e.status === 400 && /成环/.test(e.message))
    assert.equal(env.board.snapshot().tasks[0].coordination!.dependencies, undefined)
    nextCoordination = { dependencies: [{ taskId: 'missing', readyWhen: 'done', requirement: '接口' }] }
    await assert.rejects(env.supervisor.applyProposal((await propose()).id), /不存在/)
  } finally { await env.close() }
})

test('主管推理期间人工更新决定，同轮备注也不能使旧提案冒用新版本', async () => {
  let changed: Promise<unknown> | undefined
  const env = await setupEnv(() => {
    changed = env.board.mutate(undefined, (b) => { b.tasks[0].coordination!.decisions![0].conclusion = '推理期间人工作出的新结论' })
    return JSON.stringify({ reply: '旧快照建议', actions: [{ kind: 'comment', taskId: 'KB-001', text: '本轮协调备注' }], proposals: [{ kind: 'optimize_task', taskId: 'KB-001', summary: '沿用旧字段',
      coordination: { decisions: [{ id: 'C4', topic: '字段', conclusion: '旧快照的字段', status: 'confirmed' }] } }] })
  })
  try {
    await env.board.mutate(undefined, (b) => { b.tasks[0].coordination = { decisions: [{ id: 'C4', topic: '字段', conclusion: '旧快照的字段', status: 'confirmed' }] } })
    await env.supervisor.chat({ message: '优化交接记录' })
    await env.supervisor.waitIdle()
    await changed
    const proposal = env.supervisor.snapshot().messages.flatMap((m) => m.proposals ?? [])[0]
    assert.ok(proposal)
    await assert.rejects(env.supervisor.applyProposal(proposal.id), /任务已更新/)
    assert.equal(env.board.snapshot().tasks[0].coordination!.decisions![0].conclusion, '推理期间人工作出的新结论')
  } finally { await env.close() }
})

test('执行与审查自动复用共享决定，零修改的后续轮次仍能看到此前交付', async () => {
  const prompts: string[] = []
  let round = 0
  const env = await setupEnv(({ prompt, developerInstructions }) => {
    prompts.push(prompt)
    if (developerInstructions?.includes('你是专职的「代码审查 Agent」')) return JSON.stringify({ verdict: 'pass', summary: '未发现问题', findings: [] })
    return JSON.stringify({ reply: '记录本轮结论', actions: [] })
  }, { workerResponder: () => ++round === 1 ? '此前已完成查询基础层，入口 loadData，参数仅 vtPatno' : '本轮零修改，只解释已实现入口' })
  try {
    await env.board.mutate(undefined, (b) => {
      b.tasks[0].coordination = { group: '质控' }
      b.tasks[1].coordination = { group: '质控', decisions: [{ id: 'C4', topic: '字段', conclusion: '共享决定：仅 vtPatno', status: 'confirmed' }] }
    })
    await env.startWorker('KB-001')
    await env.waitWorkerDone('KB-001')
    await env.supervisor.waitIdle()
    await env.startWorker('KB-001')
    await env.waitWorkerDone('KB-001')
    await env.supervisor.waitIdle()
    const latest = prompts.filter((p) => p.includes('任务执行已结束')).at(-1)!
    assert.match(latest, /本轮零修改/)
    assert.match(latest, /此前已完成查询基础层/)
    assert.match(latest, /共享决定：仅 vtPatno/)
    const detail = JSON.parse(await readFile(join(env.directory, 'supervisor/context/tasks/KB-001.json'), 'utf8'))
    assert.equal(detail.coordinationContext.decisions[0].sourceTaskId, 'KB-002')
    await env.supervisor.startCodeReview('KB-001')
    await env.supervisor.waitIdle()
    assert.match(prompts.findLast((p) => p.includes('【待审查任务：'))!, /共享决定：仅 vtPatno/)
  } finally { await env.close() }
})

for (const timing of ['after_review', 'during_supervisor', 'during_review', 'snapshot_failure'] as const) {
  test(`阶段5：${timing} 内容变化不沿用旧审查通过，主管聊天不能绕过版本核对`, async () => {
    const repo = await mkdtemp(join(tmpdir(), 'kanban-evidence-review-'))
    const git = promisify(execFile)
    await git('git', ['init', '-q', '-b', 'main'], { cwd: repo, windowsHide: true })
    await writeFile(join(repo, 'sample.txt'), 'before\n')
    await git('git', ['-c', 'core.hooksPath=/dev/null', 'add', '.'], { cwd: repo, windowsHide: true })
    await git('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Kanban test', '-c', 'user.email=kanban-test@example.invalid', 'commit', '-qm', 'fixture'], { cwd: repo, windowsHide: true })
    const env = await setupEnv(async ({ prompt, developerInstructions }) => {
      if (developerInstructions?.includes('你是专职的「代码审查 Agent」')) {
        if (timing === 'during_review') await writeFile(join(repo, 'sample.txt'), 'changed during review\n')
        return JSON.stringify({ verdict: 'pass', summary: '原报告称通过', findings: [] })
      }
      if (prompt.includes('专职代码审查 Agent 已完成审查')) {
        if (timing !== 'during_supervisor') return JSON.stringify({ reply: '先保留审查', actions: [] })
        await writeFile(join(repo, 'sample.txt'), 'changed during supervisor\n')
      }
      return JSON.stringify({ reply: '建议进入验收', actions: [{ kind: 'move_task', taskId: 'KB-001', to: 'in_acceptance', reason: '引用通过报告' }] })
    }, { projectPath: repo })
    try {
      if (timing === 'snapshot_failure') env.codex.evidence.observe = async () => undefined
      await env.board.mutate(undefined, (draft) => { draft.tasks[0].status = 'in_review' })
      await env.supervisor.startCodeReview('KB-001'); await env.supervisor.waitIdle()
      const review = env.supervisor.listReviews('KB-001')[0]
      assert.equal(!!review.contentEvidence, timing !== 'snapshot_failure'); assert.equal(review.report?.verdict, 'pass')
      assert.equal(env.board.snapshot().tasks[0].status, 'in_review')
      if (timing === 'after_review') await writeFile(join(repo, 'sample.txt'), 'changed after review\n')
      await env.supervisor.chat({ message: '按照刚才的通过报告移入验收', taskId: 'KB-001' }); await env.supervisor.waitIdle()
      assert.equal(env.board.snapshot().tasks[0].status, 'in_review')
      assert.equal(env.supervisor.listReviews('KB-001')[0].evidenceCheck?.state, timing === 'snapshot_failure' ? 'unavailable' : 'changed')
      assert.equal(env.supervisor.snapshot().reworkCounts['KB-001'] ?? 0, 0)
      assert.equal(env.codex.list('KB-001').length, 0)
    } finally { await env.close(); await rm(repo, { recursive: true, force: true }) }
  })
}

test('开启 autoReviewOnInReview 时：执行完成 → 主管推入待审查 → 自动拉起只读审查 → 主管闭环流转', async () => {
  const env = await setupEnv(({ prompt, developerInstructions }) => {
    if (prompt.includes('任务执行已结束')) {
      return JSON.stringify({
        reply: 'KB-001 执行结束，移至待审查。',
        actions: [{ kind: 'move_task', taskId: 'KB-001', to: 'in_review', reason: '代码改动完成' }],
        proposals: [],
      })
    }
    if (developerInstructions?.includes('你是专职的「代码审查 Agent」')) {
      return JSON.stringify({
        verdict: 'pass',
        summary: '自动审查通过。',
        findings: [],
      })
    }
    if (prompt.includes('专职代码审查 Agent 已完成审查')) {
      return JSON.stringify({
        reply: '自动审查通过，已推入待验收。',
        needsAttention: true,
        actions: [{ kind: 'move_task', taskId: 'KB-001', to: 'in_acceptance', reason: '自动代码审查通过' }],
        proposals: [],
      })
    }
    return JSON.stringify({ reply: 'ok', actions: [], proposals: [] })
  })

  try {
    await env.supervisor.updateConfig({ autoReviewOnInReview: true })
    await env.startWorker('KB-001', 'workspace-write')
    await env.waitWorkerDone('KB-001')
    // 等待主管研判 -> 自动拉起审查 -> 主管处理审查结果全部结束
    for (let i = 0; i < 100; i++) {
      await env.supervisor.waitIdle()
      if (env.board.snapshot().tasks.find((t) => t.id === 'KB-001')?.status === 'in_acceptance') break
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.equal(env.board.snapshot().tasks.find((t) => t.id === 'KB-001')!.status, 'in_acceptance')
    assert.equal(env.supervisor.listReviews('KB-001').length, 1)
  } finally {
    await env.close()
  }
})

test('HTTP 接口：主管配置、对话、已读、重置、提案处理与审查接口均受本地会话与 CSRF 保护', async () => {
  const env = await setupEnv(({ developerInstructions }) => {
    if (developerInstructions?.includes('你是专职的「代码审查 Agent」')) {
      return JSON.stringify({ verdict: 'pass', summary: '接口审查通过', findings: [] })
    }
    return JSON.stringify({
      reply: '已收到对话请求',
      actions: [],
      proposals: [{
        kind: 'create_task',
        projectId: 'kanban',
        summary: '测试提案',
        title: '通过接口采纳的任务',
        description: '描述',
      }],
    })
  })
  const uiKey = 'ABCD-EFGH-JKMN'
  const server = createBoardServer(env.board, undefined, { uiKey, codex: env.codex, supervisor: env.supervisor })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as { port: number }
  const origin = `http://127.0.0.1:${port}`

  try {
    // 未认证拒绝
    const unauth = await fetch(`${origin}/api/supervisor`)
    assert.equal(unauth.status, 401)

    // 一次性配对
    const pair = await fetch(`${origin}/api/pairing`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: uiKey }),
    })
    assert.equal(pair.status, 200)
    const cookie = pair.headers.get('set-cookie')!.split(';')[0]
    const { csrf } = await pair.json() as { csrf: string }
    const headers = { Origin: origin, Cookie: cookie, 'X-Kanban-CSRF': csrf, 'Content-Type': 'application/json' }

    // 获取状态 & 更新配置
    const initial = await (await fetch(`${origin}/api/supervisor`, { headers })).json() as any
    assert.equal(initial.config.enabled, true)

    const patched = await fetch(`${origin}/api/supervisor/config`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ maxReworkCycles: 3, reviewerModel: 'gpt-review-model' }),
    })
    assert.equal(patched.status, 200)
    const patchedState = await patched.json() as any
    assert.equal(patchedState.config.maxReworkCycles, 3)
    assert.equal(patchedState.config.reviewerModel, 'gpt-review-model')

    const prompt = '请检查当前项目进展。\n'.repeat(500)
    const shortcutRes = await fetch(`${origin}/api/supervisor/config`, {
      method: 'PATCH', headers,
      body: JSON.stringify({ addPromptShortcut: { title: '项目进展', prompt } }),
    })
    assert.equal(shortcutRes.status, 200)
    const shortcutState = await shortcutRes.json() as any
    assert.equal(shortcutState.config.promptShortcuts[0].prompt, prompt)
    assert.equal(shortcutState.messages.length, initial.messages.length)

    const invalidTitleRes = await fetch(`${origin}/api/supervisor/config`, {
      method: 'PATCH', headers,
      body: JSON.stringify({ addPromptShortcut: { title: '长'.repeat(MAX_SUPERVISOR_PROMPT_TITLE + 1), prompt: '内容' } }),
    })
    assert.equal(invalidTitleRes.status, 400)
    const removeShortcutRes = await fetch(`${origin}/api/supervisor/config`, {
      method: 'PATCH', headers,
      body: JSON.stringify({ removePromptShortcutId: shortcutState.config.promptShortcuts[0].id }),
    })
    assert.equal(removeShortcutRes.status, 200)
    assert.deepEqual((await removeShortcutRes.json() as any).config.promptShortcuts, [])

    // 对话并返回 202
    const chatRes = await fetch(`${origin}/api/supervisor/chat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ message: '帮我拆一个任务' }),
    })
    assert.equal(chatRes.status, 202)
    await env.supervisor.waitIdle()

    const afterChat = await (await fetch(`${origin}/api/supervisor`, { headers })).json() as any
    const proposal = afterChat.messages.flatMap((m: any) => m.proposals ?? [])[0]
    assert.ok(proposal)

    // 忽略提案
    const dismissRes = await fetch(`${origin}/api/supervisor/proposals/${proposal.id}/dismiss`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    })
    assert.equal(dismissRes.status, 200)

    // 标记已读
    const readRes = await fetch(`${origin}/api/supervisor/read`, { method: 'POST', headers, body: JSON.stringify({}) })
    assert.equal(readRes.status, 200)
    assert.equal((await readRes.json() as any).unreadCount, 0)

    // 发起只读代码审查
    const reviewRes = await fetch(`${origin}/api/tasks/KB-001/reviews`, { method: 'POST', headers, body: JSON.stringify({}) })
    assert.equal(reviewRes.status, 202)
    await env.supervisor.waitIdle()

    const listRes = await (await fetch(`${origin}/api/tasks/KB-001/reviews`, { headers })).json() as any
    assert.equal(listRes.reviews.length, 1)
    assert.equal(listRes.reviews[0].status, 'completed')

    // 重置会话
    const resetRes = await fetch(`${origin}/api/supervisor/reset`, { method: 'POST', headers, body: JSON.stringify({ clearMessages: true }) })
    assert.equal(resetRes.status, 200)
    assert.equal((await resetRes.json() as any).messages.length, 0)
  } finally {
    server.close()
    await env.close()
  }
})

test('[P1-1] App Server 初始化阶段断连不会产生未捕获 Promise 拒绝或退出进程', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-sup-initfail-'))
  const board = await BoardStore.open(directory)
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)

  const failingConnect: CodexConnector = async (_cwd, _onMessage, onFailure) => {
    onFailure(new Error('模拟 App Server 初始化期间提前退出'))
    throw new Error('初始化连接失败')
  }
  const supervisor = await SupervisorService.open(directory, board, { connect: failingConnect, turnTimeoutMs: 5000 })
  try {
    await supervisor.chat({ message: '测试初始化断连' })
    await supervisor.waitIdle()
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(unhandled.length, 0)
    const last = supervisor.snapshot().messages.at(-1)!
    assert.equal(last.role, 'system')
    assert.match(last.text, /初始化连接失败|提前退出/)
  } finally {
    process.removeListener('unhandledRejection', onUnhandled)
    await supervisor.close()
    await board.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('[P1-2] 审查或执行期间修改任务需求后，过期结果保留展示但不得自动推进状态', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-sup-stale-'))
  const board = await BoardStore.open(directory)
  const data = createDemoBoard()
  data.projects = [{ ...data.projects[0], path: directory }]
  data.tasks = [
    { ...data.tasks[0], id: 'KB-001', projectId: 'kanban', status: 'in_review', title: '旧需求标题', description: '旧需求描述' },
    { ...data.tasks[1], id: 'KB-002', projectId: 'kanban', status: 'todo', title: '执行期被修改的任务', description: '初始描述' },
  ]
  data.nextNumber = 3
  await board.replace(0, data)

  let releaseReview!: () => void
  const reviewStarted = new Promise<void>((resolve) => {
    // 稍后由 mock 触发
    void resolve
  })
  let markReviewTurnStarted!: () => void
  const reviewTurnStarted = new Promise<void>((resolve) => { markReviewTurnStarted = resolve })
  let releaseWorker!: () => void
  let markWorkerTurnStarted!: () => void
  const workerTurnStarted = new Promise<void>((resolve) => { markWorkerTurnStarted = resolve })

  const heldSupervisorConnect: CodexConnector = async (cwd, onMessage) => {
    let tid = ''
    let devInstructions = ''
    return {
      request: async (method, params) => {
        if (method === 'thread/start' || method === 'thread/resume') {
          tid = method === 'thread/resume' ? String(params.threadId) : `t-${randomUUID()}`
          devInstructions = typeof params.developerInstructions === 'string' ? params.developerInstructions : ''
          return { thread: { id: tid }, cwd, model: 'gpt-test-model', approvalPolicy: 'never', approvalsReviewer: 'user', sandbox: { type: 'readOnly', networkAccess: false } }
        }
        if (method === 'turn/start') {
          const turnId = `turn-${randomUUID()}`
          if (devInstructions.includes('你是专职的「代码审查 Agent」')) {
            markReviewTurnStarted()
            releaseReview = () => {
              onMessage({ method: 'item/completed', params: { threadId: tid, turnId, item: { type: 'agentMessage', text: JSON.stringify({ verdict: 'pass', summary: '基于旧版本审查通过', findings: [] }) } } })
              onMessage({ method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'completed' } } })
            }
          } else {
            setTimeout(() => {
              onMessage({ method: 'item/completed', params: { threadId: tid, turnId, item: { type: 'agentMessage', text: JSON.stringify({ reply: '不应自动移卡', actions: [{ kind: 'move_task', taskId: 'KB-001', to: 'in_acceptance', reason: '旧审查通过' }, { kind: 'move_task', taskId: 'KB-002', to: 'in_review', reason: '旧执行完成' }], proposals: [] }) } } })
              onMessage({ method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'completed' } } })
            }, 10)
          }
          return { turn: { id: turnId } }
        }
        return {}
      },
      respond: () => {}, reject: () => {}, close: async () => {},
    }
  }

  const heldWorkerConnect: CodexConnector = async (cwd, onMessage) => {
    let tid = ''
    return {
      request: async (method, params) => {
        if (method === 'thread/start') {
          tid = `wt-${randomUUID()}`
          return { thread: { id: tid }, cwd, model: 'gpt-test-model', approvalPolicy: 'never', approvalsReviewer: 'user', sandbox: { type: 'workspaceWrite', networkAccess: false, writableRoots: [], excludeTmpdirEnvVar: true, excludeSlashTmp: true } }
        }
        if (method === 'turn/start') {
          const turnId = `wturn-${randomUUID()}`
          markWorkerTurnStarted()
          releaseWorker = () => {
            onMessage({ method: 'item/completed', params: { threadId: tid, turnId, item: { type: 'agentMessage', text: '旧执行输出' } } })
            onMessage({ method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'completed' } } })
          }
          return { turn: { id: turnId } }
        }
        return {}
      },
      respond: () => {}, reject: () => {}, close: async () => {},
    }
  }

  const codex = await CodexService.open(directory, board, heldWorkerConnect)
  const supervisor = await SupervisorService.open(directory, board, { codex, connect: heldSupervisorConnect, turnTimeoutMs: 5000 })
  try {
    void reviewStarted
    // 场景 A：审查期间修改任务描述，旧审查返回 pass 后不得推入待验收
    await supervisor.startCodeReview('KB-001')
    await reviewTurnStarted
    await board.mutate(undefined, (draft) => {
      draft.tasks.find((t) => t.id === 'KB-001')!.description = '审查期间被修改后的新需求'
    })
    releaseReview()
    await supervisor.waitIdle()

    assert.equal(board.snapshot().tasks.find((t) => t.id === 'KB-001')!.status, 'in_review')
    assert.equal(supervisor.listReviews('KB-001')[0].report?.verdict, 'pass')
    assert.ok(supervisor.snapshot().messages.some((m) => m.taskId === 'KB-001' && m.needsAttention && m.text.includes('未自动移动卡片')))

    // 场景 B：执行期间修改任务描述，旧执行结束后不得自动推进
    const kb2 = board.snapshot().tasks.find((t) => t.id === 'KB-002')!
    await codex.start('KB-002', {
      operationId: randomUUID(), expectedVersion: kb2.version!, model: 'gpt-test-model',
      permission: 'workspace-write', approval: 'never', fullAccessConfirmed: false,
    })
    await workerTurnStarted
    await board.mutate(undefined, (draft) => {
      draft.tasks.find((t) => t.id === 'KB-002')!.description = '执行期间追加的新需求'
    })
    releaseWorker()
    for (let i = 0; i < 100; i++) {
      if (codex.list('KB-002')[0]?.status === 'completed') break
      await new Promise((r) => setTimeout(r, 10))
    }
    await supervisor.waitIdle()

    assert.equal(board.snapshot().tasks.find((t) => t.id === 'KB-002')!.status, 'in_progress')
    assert.ok(supervisor.snapshot().messages.some((m) => m.taskId === 'KB-002' && m.needsAttention && m.text.includes('未自动移动卡片')))
  } finally {
    await supervisor.close()
    await codex.close()
    await board.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('[P1-3] 自动事件动作严格限定在本轮任务内，跨任务移卡与评论被拦截；人工对话可跨任务调度', async () => {
  const env = await setupEnv(({ prompt, developerInstructions }) => {
    if (developerInstructions?.includes('你是专职的「代码审查 Agent」')) {
      return JSON.stringify({ verdict: 'pass', summary: 'KB-001 审查通过', findings: [] })
    }
    if (prompt.includes('专职代码审查 Agent 已完成审查')) {
      return JSON.stringify({
        reply: '故意返回跨任务动作测试拦截',
        actions: [
          { kind: 'move_task', taskId: 'KB-002', to: 'in_acceptance', reason: '非法跨任务移卡' },
          { kind: 'comment', taskId: 'KB-002', text: '非法跨任务评论' },
          { kind: 'move_task', taskId: 'KB-001', to: 'in_acceptance', reason: '本轮任务审查通过' },
        ],
        proposals: [],
      })
    }
    return JSON.stringify({
      reply: '已按你的对话指令把 KB-002 移到待验收',
      actions: [{ kind: 'move_task', taskId: 'KB-002', to: 'in_acceptance', reason: '人工对话确认移卡' }],
      proposals: [],
    })
  })
  try {
    await env.board.mutate(undefined, (draft) => {
      draft.tasks.find((t) => t.id === 'KB-001')!.status = 'in_review'
      draft.tasks.find((t) => t.id === 'KB-002')!.status = 'in_review'
    })

    await env.supervisor.startCodeReview('KB-001')
    await env.supervisor.waitIdle()

    assert.equal(env.board.snapshot().tasks.find((t) => t.id === 'KB-001')!.status, 'in_acceptance')
    const kb2AfterAuto = env.board.snapshot().tasks.find((t) => t.id === 'KB-002')!
    assert.equal(kb2AfterAuto.status, 'in_review')
    assert.equal(kb2AfterAuto.activity.some((e) => e.text.includes('非法跨任务评论')), false)

    // 人工全局对话保留跨任务能力
    await env.supervisor.chat({ message: '把 KB-002 移到待验收' })
    await env.supervisor.waitIdle()
    assert.equal(env.board.snapshot().tasks.find((t) => t.id === 'KB-002')!.status, 'in_acceptance')
  } finally {
    await env.close()
  }
})

test('[P2-4 & P2-5] 并发采纳同一提案不会重复建卡，并发启动同一任务代码审查严格防重', async () => {
  const env = await setupEnv(({ developerInstructions }) => {
    if (developerInstructions?.includes('你是专职的「代码审查 Agent」')) {
      return JSON.stringify({ verdict: 'pass', summary: '通过', findings: [] })
    }
    return JSON.stringify({
      reply: '给出建卡提案',
      actions: [],
      proposals: [{
        kind: 'create_task',
        projectId: 'kanban',
        summary: '并发去重测试',
        title: '唯一创建的任务',
        description: '只能创建一张',
      }],
    })
  })
  try {
    await env.supervisor.chat({ message: '请生成一个建卡提案' })
    await env.supervisor.waitIdle()
    const proposal = env.supervisor.snapshot().messages.flatMap((m) => m.proposals ?? [])[0]!

    // 并发两次采纳同一提案
    const [a, b] = await Promise.allSettled([
      env.supervisor.applyProposal(proposal.id),
      env.supervisor.applyProposal(proposal.id),
    ])
    assert.equal([a, b].filter((r) => r.status === 'fulfilled').length, 1)
    assert.equal([a, b].filter((r) => r.status === 'rejected').length, 1)
    assert.equal(env.board.snapshot().tasks.filter((t) => t.title === '唯一创建的任务').length, 1)

    // 并发两次启动同一任务代码审查
    const [r1, r2] = await Promise.allSettled([
      env.supervisor.startCodeReview('KB-001'),
      env.supervisor.startCodeReview('KB-001'),
    ])
    assert.equal([r1, r2].filter((r) => r.status === 'fulfilled').length, 1)
    assert.equal([r1, r2].filter((r) => r.status === 'rejected').length, 1)
    await env.supervisor.waitIdle()
    assert.equal(env.supervisor.listReviews('KB-001').length, 1)
  } finally {
    await env.close()
  }
})

test('[P2-6] 开启 autoReviewOnInReview 后，主管对话送审与人工 PUT /api/board 送审均自动拉起审查', async () => {
  const env = await setupEnv(({ prompt, developerInstructions }) => {
    if (developerInstructions?.includes('你是专职的「代码审查 Agent」')) {
      return JSON.stringify({ verdict: 'pass', summary: '自动审查通过', findings: [] })
    }
    if (prompt.includes('专职代码审查 Agent 已完成审查')) {
      const targetId = prompt.includes('任务：KB-002') ? 'KB-002' : 'KB-001'
      return JSON.stringify({
        reply: `${targetId} 审查通过，推入待验收。`,
        actions: [{ kind: 'move_task', taskId: targetId, to: 'in_acceptance', reason: '审查通过' }],
        proposals: [],
      })
    }
    return JSON.stringify({
      reply: '已按对话将 KB-001 送入待审查',
      actions: [{ kind: 'move_task', taskId: 'KB-001', to: 'in_review', reason: '对话送审' }],
      proposals: [],
    })
  })
  const uiKey = 'AUTO-REVW-TEST'
  const server = createBoardServer(env.board, undefined, { uiKey, codex: env.codex, supervisor: env.supervisor })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as { port: number }
  const origin = `http://127.0.0.1:${port}`

  try {
    await env.supervisor.updateConfig({ autoReviewOnInReview: true })
    await env.board.mutate(undefined, (draft) => {
      draft.tasks.find((t) => t.id === 'KB-001')!.status = 'in_progress'
      draft.tasks.find((t) => t.id === 'KB-002')!.status = 'in_progress'
    })

    // 入口 1：主管对话把 KB-001 移入 in_review
    await env.supervisor.chat({ message: '请把 KB-001 送审' })
    for (let i = 0; i < 100; i++) {
      await env.supervisor.waitIdle()
      if (env.board.snapshot().tasks.find((t) => t.id === 'KB-001')?.status === 'in_acceptance') break
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.equal(env.supervisor.listReviews('KB-001').length, 1)
    assert.equal(env.board.snapshot().tasks.find((t) => t.id === 'KB-001')!.status, 'in_acceptance')

    // 入口 2：人工通过 PUT /api/board 把 KB-002 移入 in_review
    const pair = await fetch(`${origin}/api/pairing`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: uiKey }),
    })
    const cookie = pair.headers.get('set-cookie')!.split(';')[0]
    const { csrf } = await pair.json() as { csrf: string }
    const headers = { Origin: origin, Cookie: cookie, 'X-Kanban-CSRF': csrf, 'Content-Type': 'application/json' }
    const snapshot = env.board.snapshot()
    snapshot.tasks.find((t) => t.id === 'KB-002')!.status = 'in_review'
    const putRes = await fetch(`${origin}/api/board`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ expectedRevision: snapshot.revision, operationId: randomUUID(), board: snapshot }),
    })
    assert.equal(putRes.status, 200)

    for (let i = 0; i < 100; i++) {
      await env.supervisor.waitIdle()
      if (env.board.snapshot().tasks.find((t) => t.id === 'KB-002')?.status === 'in_acceptance') break
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.equal(env.supervisor.listReviews('KB-002').length, 1)
    assert.equal(env.board.snapshot().tasks.find((t) => t.id === 'KB-002')!.status, 'in_acceptance')
  } finally {
    server.close()
    await env.close()
  }
})

test('[P2-7] 审查报告含 blocker/major 却返回 pass 时，服务端强制校正为 changes_requested', async () => {
  const env = await setupEnv(({ prompt, developerInstructions }) => {
    if (developerInstructions?.includes('你是专职的「代码审查 Agent」')) {
      return JSON.stringify({
        verdict: 'pass',
        summary: '模型误判为通过',
        findings: [{ severity: 'blocker', file: 'server/http.ts', line: '99', issue: '缺少权限校验', suggestion: '补充鉴权', reason: '未认证请求未被拦截', impact: '越权访问', verification: '人工检查无凭证请求应返回 401' }],
      })
    }
    if (prompt.includes('专职代码审查 Agent 已完成审查')) {
      assert.ok(prompt.includes('"verdict": "changes_requested"'))
      return JSON.stringify({
        reply: '存在阻塞问题，已退回待办排队。',
        actions: [{ kind: 'move_task', taskId: 'KB-001', to: 'todo', reason: '服务端校正为需修改' }],
        proposals: [],
      })
    }
    return JSON.stringify({ reply: 'ok', actions: [], proposals: [] })
  })
  try {
    await env.board.mutate(undefined, (draft) => {
      draft.tasks.find((t) => t.id === 'KB-001')!.status = 'in_review'
    })
    await env.supervisor.startCodeReview('KB-001')
    await env.supervisor.waitIdle()

    const review = env.supervisor.listReviews('KB-001')[0]!
    assert.equal(review.report?.verdict, 'changes_requested')
    assert.match(review.report?.summary ?? '', /服务端一致性校正/)
    assert.equal(env.board.snapshot().tasks.find((t) => t.id === 'KB-001')!.status, 'todo')
  } finally {
    await env.close()
  }
})

test('审查缺少证据字段时保存失败报告并保留原始输出，不交给主管自动流转', async () => {
  const env = await setupEnv(() => JSON.stringify({ verdict: 'pass', summary: '不完整报告', findings: [{ severity: 'major', issue: '缺少依据', suggestion: '处理' }] }))
  try {
    await env.board.mutate(undefined, (draft) => { draft.tasks[0].status = 'in_review' })
    await env.supervisor.startCodeReview('KB-001')
    await env.supervisor.waitIdle()
    const review = env.supervisor.listReviews('KB-001')[0]!
    assert.equal(review.status, 'failed')
    assert.match(review.output, /不完整报告/)
    assert.match(await readFile(review.reportPath!, 'utf8'), /审查失败，不能视为通过/)
    assert.equal(env.board.snapshot().tasks[0].status, 'in_review')
    assert.equal(env.supervisorMock.calls.filter((call) => call.method === 'turn/start').length, 1)
  } finally { await env.close() }
})

test('报告目录不可写时审查失败并阻止主管推进，状态明确提示报告保存失败', async () => {
  const env = await setupEnv(() => JSON.stringify({ verdict: 'pass', summary: '静态审查无问题', findings: [] }))
  try {
    await writeFile(join(env.directory, 'review_log'), '模拟路径被普通文件占用')
    await env.board.mutate(undefined, (draft) => { draft.tasks[0].status = 'in_review' })
    await env.supervisor.startCodeReview('KB-001')
    await env.supervisor.waitIdle()
    const review = env.supervisor.listReviews('KB-001')[0]!
    assert.equal(review.status, 'failed')
    assert.match(review.error!, /报告保存失败/)
    assert.equal(review.reportPath, undefined)
    assert.equal(env.board.snapshot().tasks[0].status, 'in_review')
    assert.equal(env.supervisorMock.calls.filter((call) => call.method === 'turn/start').length, 1)
  } finally { await env.close() }
})

test('MD 留存成功但台账保存失败时，另存失败说明并让最终记录指向失败报告', async () => {
  const env = await setupEnv(() => JSON.stringify({ verdict: 'pass', summary: '模型静态结论', findings: [] }))
  try {
    await env.board.mutate(undefined, (draft) => { draft.tasks[0].status = 'in_review' })
    const service = env.supervisor as any
    const persist = service.persist.bind(service)
    let writes = 0
    service.persist = (...args: unknown[]) => ++writes === 3 ? Promise.reject(new Error('模拟结论台账落盘失败')) : persist(...args)
    await env.supervisor.startCodeReview('KB-001')
    await env.supervisor.waitIdle()
    const review = env.supervisor.listReviews('KB-001')[0]!
    assert.equal(review.status, 'failed')
    assert.equal((await readdir(join(env.directory, 'review_log'))).length, 2)
    const markdown = await readFile(review.reportPath!, 'utf8')
    assert.match(markdown, /审查失败，不能视为通过/)
    assert.match(markdown, /模拟结论台账落盘失败/)
    assert.match(markdown, /先前的模型结论报告/)
    assert.equal(env.board.snapshot().tasks[0].status, 'in_review')
    const disk = JSON.parse(await readFile(join(env.directory, 'supervisor', 'state.json'), 'utf8'))
    assert.equal(disk.reviews[0].reportPath, review.reportPath)
  } finally { await env.close() }
})

test('[P2-8] 关闭在途主管会话立即取消等待，且重启门禁拦截运行中的主管会话并可安全回滚', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-sup-close-'))
  const board = await BoardStore.open(directory)
  const data = createDemoBoard()
  data.projects = [{ ...data.projects[0], path: directory }]
  data.tasks = [{ ...data.tasks[0], id: 'KB-001', projectId: 'kanban', status: 'todo' }]
  await board.replace(0, data)

  let markTurnRunning!: () => void
  const turnRunning = new Promise<void>((resolve) => { markTurnRunning = resolve })
  const hangingConnect: CodexConnector = async (cwd) => ({
    request: async (method, params) => {
      if (method === 'thread/start') {
        return { thread: { id: 'hang-thread' }, cwd, model: 'gpt-test-model', approvalPolicy: 'never', approvalsReviewer: 'user', sandbox: { type: 'readOnly', networkAccess: false } }
      }
      if (method === 'turn/start') {
        markTurnRunning()
        return { turn: { id: 'hang-turn' } }
      }
      return {}
    },
    respond: () => {}, reject: () => {}, close: async () => {},
  })

  const codex = await CodexService.open(directory, board, hangingConnect)
  const supervisor = await SupervisorService.open(directory, board, { codex, connect: hangingConnect, turnTimeoutMs: 10_000 })
  const uiKey = 'REST-GATE-TEST'
  let restarted = false
  const server = createBoardServer(board, undefined, { uiKey, codex, supervisor, onRestart: () => { restarted = true } })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as { port: number }
  const origin = `http://127.0.0.1:${port}`

  try {
    const pair = await fetch(`${origin}/api/pairing`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: uiKey }),
    })
    const cookie = pair.headers.get('set-cookie')!.split(';')[0]
    const { csrf } = await pair.json() as { csrf: string }
    const headers = { Origin: origin, Cookie: cookie, 'X-Kanban-CSRF': csrf, 'Content-Type': 'application/json' }

    // 启动一个永不返回的挂起主管轮次
    await supervisor.chat({ message: '测试挂起关闭与重启门禁' })
    await turnRunning

    // 在途主管会话应阻止 /api/restart 返回 409，并回滚 codex.closing
    const restartRes = await fetch(`${origin}/api/restart`, { method: 'POST', headers, body: JSON.stringify({}) })
    assert.equal(restartRes.status, 409)
    assert.equal(restarted, false)

    // 关闭主管服务应立即取消等待，远小于 10 秒超时
    const startedClose = Date.now()
    await supervisor.close()
    const elapsed = Date.now() - startedClose
    assert.ok(elapsed < 1000, `Expected fast close, took ${elapsed}ms`)
  } finally {
    server.close()
    await codex.close()
    await board.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('并发会话上限为 3、进行中最多 3 个、退出后冷却间隔再自动启动排队任务，且主管/审查会话不占名额', async () => {
  assert.equal(MAX_IN_PROGRESS_TASKS, 3)
  assert.equal(EXECUTION_COOLDOWN_MS, 5 * 60_000)

  const directory = await mkdtemp(join(tmpdir(), 'kanban-queue-limit-'))
  const dirs = await Promise.all(['p1', 'p2', 'p3', 'p4', 'p5'].map(async (name) => {
    const dir = join(directory, name)
    await mkdir(dir, { recursive: true })
    return dir
  }))
  const board = await BoardStore.open(directory)
  const data = createDemoBoard()
  data.projects = dirs.map((dir, i) => ({ id: `p${i + 1}`, name: `项目 ${i + 1}`, path: dir, color: '#35967c' }))
  data.tasks = dirs.map((_, i) => ({
    ...data.tasks[0],
    id: `KB-00${i + 1}`,
    projectId: `p${i + 1}`,
    status: 'todo' as const,
    title: `并发任务 ${i + 1}`,
    description: `执行任务 ${i + 1}`,
    checklist: [],
    activity: [],
    attachments: [],
  }))
  data.nextNumber = 6
  await board.replace(0, data)

  const releases = new Map<string, () => void>()
  const runningCwd = new Set<string>()
  const workerConnect: CodexConnector = async (cwd, onMessage) => {
    let tid = ''
    return {
      request: async (method) => {
        if (method === 'thread/start') {
          tid = `t-${randomUUID()}`
          return { thread: { id: tid }, cwd, model: 'gpt-test-model', approvalPolicy: 'never', approvalsReviewer: 'user', sandbox: { type: 'readOnly', networkAccess: false } }
        }
        if (method === 'turn/start') {
          const turnId = `turn-${randomUUID()}`
          runningCwd.add(cwd)
          releases.set(cwd, () => {
            onMessage({ method: 'item/completed', params: { threadId: tid, turnId, item: { type: 'agentMessage', text: '执行完成' } } })
            onMessage({ method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'completed' } } })
          })
          return { turn: { id: turnId } }
        }
        return {}
      },
      respond: () => {}, reject: () => {}, close: async () => {},
    }
  }

  const supervisorMock = createMockCodex(({ developerInstructions }) => {
    if (developerInstructions?.includes('你是专职的「代码审查 Agent」')) {
      return JSON.stringify({ verdict: 'pass', summary: '不占执行名额的只读审查通过', findings: [] })
    }
    return JSON.stringify({ reply: '主管在线，不占执行名额。', actions: [], proposals: [] })
  })

  // 用 220ms 模拟 5 分钟冷却间隔，验证严格等待后再启动
  const codex = await CodexService.open(directory, board, workerConnect, { cooldownMs: 220, startIntervalMs: 0 })
  const supervisor = await SupervisorService.open(directory, board, { codex, connect: supervisorMock.connect, turnTimeoutMs: 5000 })
  await supervisor.updateConfig({ enabled: false }) // 本测试手动控制移出进行中以精确验证冷却计时

  const uiKey = 'QUEUE-TEST-KEY'
  const server = createBoardServer(board, undefined, { uiKey, codex, supervisor })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as { port: number }
  const origin = `http://127.0.0.1:${port}`

  const startTask = async (taskId: string) => {
    const task = board.snapshot().tasks.find((t) => t.id === taskId)!
    return codex.start(taskId, {
      operationId: randomUUID(), expectedVersion: task.version!, model: 'gpt-test-model',
      permission: 'read-only', approval: 'never', fullAccessConfirmed: false,
    })
  }
  const waitRunning = async (taskId: string) => {
    for (let i = 0; i < 150; i++) {
      if (codex.list(taskId)[0]?.status === 'running') return
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.fail(`${taskId} did not enter running state: ${JSON.stringify(codex.list(taskId))}`)
  }

  try {
    // 1. 启动前 3 个任务，全部进入 running 和 in_progress
    await startTask('KB-001')
    await startTask('KB-002')
    await startTask('KB-003')
    await Promise.all([waitRunning('KB-001'), waitRunning('KB-002'), waitRunning('KB-003')])
    assert.equal(board.snapshot().tasks.filter((t) => t.status === 'in_progress').length, 3)

    // 2. 强行将第 4 个任务直接改到 in_progress 必须被 BoardStore 拒绝（最多 3 个）
    await assert.rejects(
      board.mutate(undefined, (draft) => { draft.tasks.find((t) => t.id === 'KB-004')!.status = 'in_progress' }),
      /最多只能同时执行 3 个任务/,
    )

    // 3. 启动第 4、第 5 个任务 → 自动进入排队（status='queued'），卡片保留在 todo
    const q4 = await startTask('KB-004')
    const q5 = await startTask('KB-005')
    assert.equal(q4.status, 'queued')
    assert.equal(q4.queuePosition, 1)
    assert.equal(q5.status, 'queued')
    assert.equal(q5.queuePosition, 2)
    assert.equal(board.snapshot().tasks.find((t) => t.id === 'KB-004')!.status, 'todo')
    assert.equal(board.snapshot().tasks.find((t) => t.id === 'KB-005')!.status, 'todo')

    // 4. 在 3 个执行会话满载期间，主管对话和专职代码审查 Agent 均不占名额，可正常运行
    await supervisor.chat({ message: '3 个任务满载时主管是否仍可响应？' })
    await supervisor.startCodeReview('KB-001')
    await supervisor.waitIdle()
    assert.equal(supervisor.listReviews('KB-001')[0].status, 'completed')

    // 5. 取消第 5 个任务的排队
    await codex.stop(q5.id)
    assert.equal(codex.list('KB-005')[0].status, 'interrupted')
    assert.equal(codex.queueSnapshot().queuedRuns.length, 1)

    // 6. 校验 /api/codex/queue 接口返回正确的并发与排队状态
    const pair = await fetch(`${origin}/api/pairing`, {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ key: uiKey }),
    })
    const cookie = pair.headers.get('set-cookie')!.split(';')[0]
    const { csrf } = await pair.json() as { csrf: string }
    const queueRes = await (await fetch(`${origin}/api/codex/queue`, { headers: { Origin: origin, Cookie: cookie, 'X-Kanban-CSRF': csrf } })).json() as any
    assert.equal(queueRes.maxConcurrent, 3)
    assert.equal(queueRes.inProgressCount, 3)
    assert.equal(queueRes.queuedRuns.length, 1)
    assert.equal(queueRes.queuedRuns[0].taskId, 'KB-004')

    // 7. KB-001 执行完毕并退出进行中（移入待审查）→ 触发冷却期，KB-004 不能立刻启动
    releases.get(dirs[0])!()
    for (let i = 0; i < 100; i++) {
      if (codex.list('KB-001')[0].status === 'completed') break
      await new Promise((r) => setTimeout(r, 10))
    }
    const exitTime = Date.now()
    await board.mutate(undefined, (draft) => { draft.tasks.find((t) => t.id === 'KB-001')!.status = 'in_review' })
    // 冷却期内（80ms < 220ms），KB-004 必须仍在排队，不得立刻启动
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(codex.list('KB-004')[0].status, 'queued')
    assert.equal(board.snapshot().tasks.find((t) => t.id === 'KB-004')!.status, 'todo')
    assert.ok(codex.queueSnapshot().coolingSlots.length >= 1)

    // 8. 冷却期结束后，KB-004 自动进入进行中并启动 Codex 执行
    await waitRunning('KB-004')
    assert.ok(Date.now() - exitTime >= 180, 'KB-004 started before cooldown finished')
    assert.equal(board.snapshot().tasks.find((t) => t.id === 'KB-004')!.status, 'in_progress')
    assert.equal(board.snapshot().tasks.filter((t) => t.status === 'in_progress').length, 3)

    // 清理剩余挂起会话
    for (const dir of [dirs[1], dirs[2], dirs[3]]) releases.get(dir)?.()
  } finally {
    server.close()
    await supervisor.close()
    await codex.close()
    await board.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('主管会话指令通过 developerInstructions 传递，每轮消息不重复系统说明与全量看板，并同步只读快照目录', async () => {
  const seenTurns: Array<{ method: string; prompt: string; developerInstructions?: string }> = []
  const env = await setupEnv((ctx) => {
    seenTurns.push({ method: ctx.method, prompt: ctx.prompt, developerInstructions: ctx.developerInstructions })
    if (ctx.developerInstructions?.includes('你是专职的「代码审查 Agent」')) {
      return JSON.stringify({ verdict: 'pass', summary: '审查通过', findings: [] })
    }
    return JSON.stringify({ reply: '已收到', actions: [], proposals: [] })
  })
  try {
    // 第 1 轮全局对话：thread/start 携带 developerInstructions，user prompt 极简且不含系统设定与全量看板
    await env.supervisor.chat({ message: 'helo' })
    await env.supervisor.waitIdle()

    // 第 2 轮无变更对话：thread/resume 仍携带 developerInstructions，快照版本号保持一致
    await env.supervisor.chat({ message: '再来一句' })
    await env.supervisor.waitIdle()

    assert.equal(seenTurns.length, 2)
    assert.equal(seenTurns[0].method, 'thread/start')
    assert.equal(seenTurns[1].method, 'thread/resume')
    for (const turn of seenTurns) {
      assert.match(turn.developerInstructions ?? '', /你是 Kanban 看板的全局「主管 Agent」/)
      assert.match(turn.developerInstructions ?? '', /context\/board-summary\.json/)
      assert.doesNotMatch(turn.prompt, /你是 Kanban 看板的全局「主管 Agent」/)
      assert.doesNotMatch(turn.prompt, /【全部任务概览/)
      assert.doesNotMatch(turn.prompt, /【当前看板项目】/)
      assert.match(turn.prompt, /^\[看板快照: r\d+-[0-9a-f]{8}\]/)
    }
    const ver1 = /^\[看板快照: ([^\]]+)\]/.exec(seenTurns[0].prompt)?.[1]
    const ver2 = /^\[看板快照: ([^\]]+)\]/.exec(seenTurns[1].prompt)?.[1]
    assert.ok(ver1)
    assert.equal(ver1, ver2)

    // 校验只读快照文件内容完整
    const contextDir = join(env.directory, 'supervisor', 'context')
    const summary = JSON.parse(await readFile(join(contextDir, 'board-summary.json'), 'utf8'))
    assert.equal(summary.snapshotVersion, ver1)
    assert.equal(summary.taskCount, 2)
    assert.equal(summary.projects[0].id, 'kanban')
    assert.equal(summary.tasks[0].detailFile, 'context/tasks/KB-001.json')
    const kb1Detail = JSON.parse(await readFile(join(contextDir, 'tasks', 'KB-001.json'), 'utf8'))
    assert.equal(kb1Detail.id, 'KB-001')
    assert.equal(kb1Detail.description, '请修改服务端登录校验逻辑并补充测试。')
    assert.equal(kb1Detail.projectGitSummary, undefined)

    // 第 3 轮聚焦任务对话：prompt 仅附带聚焦文件路径，聚焦任务 JSON 附带 projectGitSummary
    await env.supervisor.chat({ message: '请分析这个任务', taskId: 'KB-001' })
    await env.supervisor.waitIdle()
    assert.match(seenTurns[2].prompt, /\[聚焦任务: KB-001 -> context\/tasks\/KB-001\.json\]/)
    const kb1Focused = JSON.parse(await readFile(join(contextDir, 'tasks', 'KB-001.json'), 'utf8'))
    assert.equal(typeof kb1Focused.projectGitSummary, 'string')
    assert.ok(kb1Focused.projectGitSummary.length > 0)

    // 删除任务后快照版本号更新，且已删除任务的旧快照文件被自动清理
    await env.board.mutate(undefined, (draft) => {
      draft.tasks = draft.tasks.filter((task) => task.id !== 'KB-002')
    })
    // 外部意外删除整个 context 目录后，下一轮可自动重建
    await rm(contextDir, { recursive: true, force: true })
    await env.supervisor.chat({ message: '确认任务列表已同步' })
    await env.supervisor.waitIdle()

    const ver4 = /^\[看板快照: ([^\]]+)\]/.exec(seenTurns[3].prompt)?.[1]
    assert.ok(ver4 && ver4 !== ver1)
    const rebuiltSummary = JSON.parse(await readFile(join(contextDir, 'board-summary.json'), 'utf8'))
    assert.equal(rebuiltSummary.taskCount, 1)
    const taskFiles = await readdir(join(contextDir, 'tasks'))
    assert.deepEqual(taskFiles, ['KB-001.json'])

    // 专职代码审查同样走 developerInstructions，不在 user prompt 中重复系统角色说明
    await env.supervisor.startCodeReview('KB-001')
    await env.supervisor.waitIdle()
    const reviewTurn = seenTurns.find((turn) => turn.developerInstructions?.includes('你是专职的「代码审查 Agent」'))
    assert.ok(reviewTurn)
    assert.doesNotMatch(reviewTurn.prompt, /你是专职的「代码审查 Agent」/)
    assert.match(reviewTurn.prompt, /【待审查任务：KB-001/)
  } finally {
    await env.close()
  }
})

test('快照边界保护：异常任务 ID 无法越出 context/tasks 目录，且排队期间删除聚焦任务不会崩溃', async () => {
  const seenPrompts: string[] = []
  let releaseFirstTurn!: () => void
  let markFirstTurn!: () => void
  const firstTurnStarted = new Promise<void>((resolve) => { markFirstTurn = resolve })

  const directory = await mkdtemp(join(tmpdir(), 'kanban-sup-ctx-edge-'))
  const board = await BoardStore.open(directory)
  const data = createDemoBoard()
  data.projects = [{ ...data.projects[0], path: directory }]
  data.tasks = [
    { ...data.tasks[0], id: 'KB-001', projectId: 'kanban', status: 'todo', title: '常规任务' },
    { ...data.tasks[1], id: '../escape-task', projectId: 'kanban', status: 'todo', title: '异常 ID 任务' },
  ]
  data.nextNumber = 3
  await board.replace(0, data)

  let turnIndex = 0
  const connect: CodexConnector = async (cwd, onMessage) => {
    let tid = ''
    return {
      request: async (method, params) => {
        if (method === 'thread/start' || method === 'thread/resume') {
          tid = method === 'thread/resume' ? String(params.threadId) : 'edge-thread'
          return { thread: { id: tid }, cwd, model: 'gpt-test-model', approvalPolicy: 'never', approvalsReviewer: 'user', sandbox: { type: 'readOnly', networkAccess: false } }
        }
        if (method === 'turn/start') {
          const current = ++turnIndex
          const turnId = `edge-turn-${current}`
          const input = Array.isArray(params.input) ? params.input as Array<{ text?: unknown }> : []
          seenPrompts.push(String(input[0]?.text ?? ''))
          const finish = () => {
            onMessage({ method: 'item/completed', params: { threadId: tid, turnId, item: { type: 'agentMessage', text: JSON.stringify({ reply: `第 ${current} 轮完成`, actions: [], proposals: [] }) } } })
            onMessage({ method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'completed' } } })
          }
          if (current === 1) {
            markFirstTurn()
            releaseFirstTurn = finish
          } else {
            setTimeout(finish, 10)
          }
          return { turn: { id: turnId } }
        }
        return {}
      },
      respond: () => {}, reject: () => {}, close: async () => {},
    }
  }

  const supervisor = await SupervisorService.open(directory, board, { connect, turnTimeoutMs: 5000 })
  try {
    // 发起第 1 轮占位，并排队一条聚焦 KB-001 的第 2 轮对话，随后在第 2 轮开始前删掉 KB-001
    await supervisor.chat({ message: '第一轮占位' })
    await firstTurnStarted
    await supervisor.chat({ message: '分析即将被删除的任务', taskId: 'KB-001' })
    await board.mutate(undefined, (draft) => {
      draft.tasks = draft.tasks.filter((task) => task.id !== 'KB-001')
    })
    releaseFirstTurn()
    await supervisor.waitIdle()

    assert.equal(seenPrompts.length, 2)
    assert.match(seenPrompts[1], /\[聚焦任务: KB-001（当前台账中未找到该任务）\]/)

    // 异常任务 ID 被哈希到安全文件名，未逃逸出 context/tasks 目录
    const tasksDir = join(directory, 'supervisor', 'context', 'tasks')
    const files = await readdir(tasksDir)
    assert.equal(files.length, 1)
    assert.match(files[0], /^task-[0-9a-f]{16}\.json$/)
    const summary = JSON.parse(await readFile(join(directory, 'supervisor', 'context', 'board-summary.json'), 'utf8'))
    assert.equal(summary.tasks[0].id, '../escape-task')
    assert.equal(summary.tasks[0].detailFile, `context/tasks/${files[0]}`)
  } finally {
    await supervisor.close()
    await board.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('主管主动新开对话：清空当前线程、保留历史并写入分隔提示，下一轮建立全新线程', async () => {
  const seenMethods: string[] = []
  const env = await setupEnv((ctx) => {
    seenMethods.push(ctx.method)
    return JSON.stringify({ reply: `收到：${ctx.prompt.split('\n').at(-1)}`, actions: [], proposals: [] })
  })
  try {
    await env.supervisor.chat({ message: '第一轮消息' })
    await env.supervisor.waitIdle()
    const firstState = env.supervisor.snapshot()
    assert.ok(firstState.threadId)
    const firstThreadId = firstState.threadId

    // 主动新开对话（clearMessages=false）：清空线程但保留上方消息，并插入系统分隔提示
    const afterNewChat = await env.supervisor.reset({ clearMessages: false })
    assert.equal(afterNewChat.threadId, undefined)
    assert.equal(afterNewChat.effectiveModel, undefined)
    assert.equal(afterNewChat.messages.length, firstState.messages.length + 1)
    const divider = afterNewChat.messages.at(-1)!
    assert.equal(divider.role, 'system')
    assert.match(divider.text, /已开启新对话/)
    assert.equal(afterNewChat.unreadCount, 0)

    // 已是新对话状态再次调用 reset(false) 保持幂等，不重复堆叠分隔提示
    const repeated = await env.supervisor.reset({ clearMessages: false })
    assert.equal(repeated.messages.length, afterNewChat.messages.length)

    // 下一轮消息重新走 thread/start，建立全新线程 ID
    await env.supervisor.chat({ message: '新对话第一句' })
    await env.supervisor.waitIdle()
    const secondState = env.supervisor.snapshot()
    assert.ok(secondState.threadId)
    assert.notEqual(secondState.threadId, firstThreadId)
    assert.deepEqual(seenMethods, ['thread/start', 'thread/start'])
  } finally {
    await env.close()
  }
})



