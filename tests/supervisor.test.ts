import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { BoardStore } from '../server/store.ts'
import { CodexService } from '../server/codex.ts'
import { SupervisorService, extractJsonObject } from '../server/supervisor.ts'
import { createBoardServer } from '../server/http.ts'
import { createDemoBoard } from '../src/data.ts'
import type { CodexConnector, RpcMessage } from '../server/codex-rpc.ts'
import type { CodexStart } from '../src/codex-types.ts'

interface MockTurnContext {
  cwd: string
  prompt: string
  method: 'thread/start' | 'thread/resume'
  model: string | null
  sandbox: string
  approvalPolicy: string
}

function createMockCodex(responder: (ctx: MockTurnContext) => string, options: {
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

    return {
      request: async (method, params) => {
        calls.push({ method, params, cwd })
        if (method === 'thread/start' || method === 'thread/resume') {
          if (method === 'thread/resume' && options.failResumeOnce && !failedResume) {
            failedResume = true
            throw new Error('模拟旧线程不存在')
          }
          lastMethod = method
          lastModel = params.model ?? null
          lastSandbox = params.sandbox
          lastApproval = params.approvalPolicy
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
          const prompt = String(params.input?.[0]?.text ?? '')
          const reply = responder({ cwd, prompt, method: lastMethod, model: lastModel, sandbox: lastSandbox, approvalPolicy: lastApproval })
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
  supervisorResponder: (ctx: MockTurnContext) => string,
  options: {
    workerResponder?: (ctx: MockTurnContext) => string
    supervisorMockOptions?: Parameters<typeof createMockCodex>[1]
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-supervisor-'))
  const board = await BoardStore.open(directory)
  const data = createDemoBoard()
  data.projects = [{ ...data.projects[0], path: directory }]
  data.tasks = [
    { ...data.tasks[0], id: 'KB-001', projectId: 'kanban', status: 'todo', title: '修复登录校验逻辑', description: '请修改服务端登录校验逻辑并补充测试。' },
    { ...data.tasks[1], id: 'KB-002', projectId: 'kanban', status: 'todo', title: '排查启动慢的原因', description: '只排查和输出诊断报告，不要修改代码。' },
  ]
  data.nextNumber = 3
  await board.replace(0, data)

  const workerMock = createMockCodex(options.workerResponder ?? (() => '已完成代码修改，共修改 2 个文件并通过单测。'))
  const supervisorMock = createMockCodex(supervisorResponder, options.supervisorMockOptions)
  const codex = await CodexService.open(directory, board, workerMock.connect)
  const supervisor = await SupervisorService.open(directory, board, { codex, connect: supervisorMock.connect, turnTimeoutMs: 5000 })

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

test('extractJsonObject 支持 fenced JSON、纯 JSON 与前后夹杂文字', () => {
  assert.deepEqual(extractJsonObject('```json\n{"reply":"ok"}\n```'), { reply: 'ok' })
  assert.deepEqual(extractJsonObject('{"reply":"plain"}'), { reply: 'plain' })
  assert.deepEqual(extractJsonObject('说明文字 {"reply":"wrapped","actions":[]} 结尾'), { reply: 'wrapped', actions: [] })
  assert.equal(extractJsonObject('没有 JSON 内容'), undefined)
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
  const env = await setupEnv(({ prompt }) => {
    // 识别专职代码审查 Agent 提示词
    if (prompt.includes('你是专职的「代码审查 Agent」')) {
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
          reply: '代码审查发现 1 项阻塞问题，已退回「进行中」并整理返工清单，请确认后手动继续执行。',
          needsAttention: true,
          actions: [
            { kind: 'move_task', taskId: 'KB-001', to: 'in_progress', reason: '审查发现 1 项阻塞问题需修改' },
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

    // 第一轮审查：有问题 → 主管退回 in_progress + 转述意见 + 不自动启动 worker
    const r1 = await env.supervisor.startCodeReview('KB-001')
    assert.equal(r1.status, 'running')
    await env.supervisor.waitIdle()

    const kb1AfterReject = env.board.snapshot().tasks.find((t) => t.id === 'KB-001')!
    assert.equal(kb1AfterReject.status, 'in_progress')
    assert.ok(kb1AfterReject.activity.some((e) => e.kind === 'review' && e.source?.id === 'supervisor' && e.text.includes('返工清单')))
    assert.equal(env.supervisor.snapshot().reworkCounts['KB-001'], 1)
    // 绝不自动启动执行 Agent 返工
    assert.equal(env.codex.list('KB-001').length, 0)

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

test('开启 autoReviewOnInReview 时：执行完成 → 主管推入待审查 → 自动拉起只读审查 → 主管闭环流转', async () => {
  const env = await setupEnv(({ prompt }) => {
    if (prompt.includes('任务执行已结束')) {
      return JSON.stringify({
        reply: 'KB-001 执行结束，移至待审查。',
        actions: [{ kind: 'move_task', taskId: 'KB-001', to: 'in_review', reason: '代码改动完成' }],
        proposals: [],
      })
    }
    if (prompt.includes('你是专职的「代码审查 Agent」')) {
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
  const env = await setupEnv(({ prompt }) => {
    if (prompt.includes('你是专职的「代码审查 Agent」')) {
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
