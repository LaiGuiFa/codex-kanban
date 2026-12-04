import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { BoardError, type BoardStore } from './store.ts'
import type { AgentRegistry } from './agents.ts'
import { handleMcp } from './mcp.ts'
import { z } from 'zod'
import type { AttachmentStore } from './attachments.ts'
import { taskProject, validateBoard, type BoardData } from '../src/data.ts'
import { projectGitBranches, projectGitOverview, projectGitPatch } from './git.ts'
import type { GitMode } from '../src/git-types.ts'
import type { CodexService } from './codex.ts'
import type { SupervisorService } from './supervisor.ts'
import { BrowserRegistry } from './browsers.ts'
import { OneTimeKeyStore } from './one-time-key.ts'
import {
  assertOrdinaryTaskMove,
  handleAddComment,
  handleEmptyTrash,
  handlePurgeTask,
  handleUpdateCoordination,
  handleRestoreTask,
  handleTaskTransition,
  handleToggleChecklist,
  handleTrashTask,
} from './task-routes.ts'
import {
  assertProjectCanBeTrashed,
  handlePurgeProject,
  handleRestoreProject,
  handleTrashProject,
} from './project-routes.ts'

interface ServiceOptions { oneTimeKey?: OneTimeKeyStore; uiKey?: string; agents?: AgentRegistry; attachments?: AttachmentStore; codex?: CodexService; supervisor?: SupervisorService; browsers?: BrowserRegistry; onRestart?: () => void }

export function json(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
  response.end(JSON.stringify(value))
}

function decodeParam(raw: string): string {
  try { return decodeURIComponent(raw) }
  catch { throw new BoardError(400, 'invalid_path', '请求路径编码无效。') }
}

export async function readJson(request: IncomingMessage, limit = 5_000_000): Promise<Record<string, unknown>> {
  const mediaType = request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase()
  if (mediaType !== 'application/json') throw new BoardError(415, 'content_type', '请使用 JSON 请求。')
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of request) {
    size += chunk.length
    if (size > limit) throw new BoardError(413, 'too_large', '请求内容过大。')
    chunks.push(chunk)
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid object')
    return value
  } catch { throw new BoardError(400, 'invalid_json', '请求 JSON 无效。') }
}

export function createBoardServer(store: BoardStore, fallback?: (request: IncomingMessage, response: ServerResponse) => void, options: ServiceOptions = {}) {
  const sessions = new Map<string, { csrf: string; expires: number; browserId: string }>()
  const browsers = options.browsers ?? new BrowserRegistry()
  const oneTimeKey = options.oneTimeKey ?? new OneTimeKeyStore(options.uiKey)
  const instanceId = randomBytes(16).toString('hex')
  let restarting = false

  const sseClients = new Set<{ response: ServerResponse; sessionId: string; browserId: string; heartbeat: ReturnType<typeof setInterval> }>()
  const isSseClientValid = (client: { sessionId: string; browserId: string }) => {
    const activeSession = sessions.get(client.sessionId)
    return Boolean(activeSession && activeSession.expires > Date.now() && activeSession.browserId === client.browserId && browsers.has(client.browserId))
  }
  const closeSseClient = (client: { response: ServerResponse; sessionId: string; browserId: string; heartbeat: ReturnType<typeof setInterval> }) => {
    clearInterval(client.heartbeat)
    sseClients.delete(client)
    if (!client.response.writableEnded && !client.response.destroyed) client.response.end()
  }
  const closeSseByBrowser = (browserId?: string) => {
    for (const client of [...sseClients]) {
      if (!browserId || client.browserId === browserId) closeSseClient(client)
    }
  }
  const broadcastSse = (event: string, data: unknown) => {
    if (!sseClients.size) return
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
    for (const client of [...sseClients]) {
      if (client.response.writableEnded || client.response.destroyed || !isSseClientValid(client)) {
        closeSseClient(client)
        continue
      }
      try { client.response.write(frame) } catch { closeSseClient(client) }
    }
  }
  const unsubscribers = [
    store.onMutated((_previous, next) => broadcastSse('board', { revision: next.revision ?? 0 })),
    options.codex?.onChanged?.((event) => broadcastSse('codex', event)),
    options.supervisor?.onChanged?.((event) => broadcastSse('supervisor', event)),
  ].filter((fn): fn is () => void => Boolean(fn))

  const server = createServer(async (request, response) => {
    try {
      const port = (response.socket?.address() as { port?: number } | null | undefined)?.port
      const hosts = [`127.0.0.1:${port}`, `localhost:${port}`]
      if (!hosts.includes(request.headers.host ?? '')) throw new BoardError(403, 'host', '拒绝非本地来源。')
      const origin = request.headers.origin
      if ((origin && origin !== `http://${request.headers.host}`) || request.headers['sec-fetch-site'] === 'cross-site') throw new BoardError(403, 'origin', '拒绝跨来源访问。')
      const url = new URL(request.url ?? '/', `http://${request.headers.host}`)
      if (url.pathname === '/mcp') {
        if (!options.agents) throw new BoardError(503, 'mcp_disabled', 'Agent 工具尚未配置。')
        const authorization = request.headers.authorization
        if (!authorization?.startsWith('Bearer ')) throw new BoardError(401, 'agent_auth', '需要 Agent Bearer 凭证。')
        const actor = options.agents.authenticate(authorization.slice(7))
        if (request.method !== 'POST') {
          response.writeHead(405, { Allow: 'POST', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
          response.end()
          return
        }
        if (restarting) throw new BoardError(503, 'restarting', '服务正在重启，请稍候再操作。')
        await handleMcp(request, response, await readJson(request, 1_000_000), store, actor, options.attachments, options.codex?.evidence)
        return
      }
      if (!url.pathname.startsWith('/api/')) {
        if (fallback) { fallback(request, response); return }
        json(response, 404, { error: 'not_found' }); return
      }
      if (request.headers.authorization) throw new BoardError(403, 'human_only', '网页接口不接受 agent 凭证。')
      if (url.pathname === '/api/pairing' && request.method === 'POST') {
        if (origin !== url.origin) throw new BoardError(403, 'origin', '请从当前看板页面输入一次性配对码。')
        const parsed = z.object({ key: z.string().trim().min(1).max(128) }).strict().safeParse(await readJson(request, 2000))
        if (!parsed.success) throw new BoardError(400, 'pairing_input', '请输入有效的一次性配对码。')
        for (const [id, entry] of sessions) if (entry.expires < Date.now()) sessions.delete(id)
        if (sessions.size >= 100) throw new BoardError(429, 'sessions', '本地会话过多，请稍后重试。')
        let aborted = false
        const onClose = () => { if (!response.writableEnded) aborted = true }
        response.once('close', onClose)
        let issued: { id: string; token: string }
        try {
          issued = await oneTimeKey.redeem(parsed.data.key, async () => {
            const created = await browsers.issue(request.headers['user-agent'] ?? '')
            if (aborted || response.destroyed) {
              await browsers.revoke(created.id)
              throw new BoardError(499, 'pairing_aborted', '连接已断开，未完成配对。')
            }
            return created
          })
        } finally {
          response.removeListener('close', onClose)
        }
        if (aborted || response.destroyed) return
        const id = randomBytes(32).toString('hex')
        const csrf = randomBytes(32).toString('hex')
        sessions.set(id, { csrf, expires: Date.now() + 12 * 3_600_000, browserId: issued.id })
        response.setHeader('Set-Cookie', `kanban_ui=${id}; HttpOnly; SameSite=Strict; Path=/`)
        json(response, 200, { csrf, browserKey: issued.token }); return
      }
      const cookie = request.headers.cookie?.split(';').map((part) => part.trim()).find((part) => part.startsWith('kanban_ui='))?.slice(10)
      const session = cookie ? sessions.get(cookie) : undefined
      if (url.pathname === '/api/session' && request.method === 'GET') {
        for (const [id, entry] of sessions) if (entry.expires < Date.now()) sessions.delete(id)
        const browserKey = request.headers['x-kanban-browser-key']
        const keyStatus = oneTimeKey.status()
        if (typeof browserKey !== 'string' || !browserKey) {
          const message = keyStatus === 'used'
            ? '当前浏览器尚未配对；本次启动的一次性配对码已使用，请重启服务生成新的配对码。'
            : keyStatus === 'invalidated'
              ? '当前浏览器尚未配对；本次启动的一次性配对码已作废，请重启服务生成新的配对码。'
              : '当前浏览器尚未配对，请输入 one_time_key.json 中的一次性配对码。'
          const code = keyStatus === 'used' ? 'pairing_used' : keyStatus === 'invalidated' ? 'pairing_invalidated' : 'pairing'
          json(response, 401, { error: code, keyStatus, message }); return
        }
        let browserId: string
        try { browserId = browsers.authenticate(browserKey) }
        catch (error) {
          if (error instanceof BoardError && error.status === 401) {
            json(response, 401, { error: error.code, keyStatus, message: error.message }); return
          }
          throw error
        }
        if (session && session.expires > Date.now() && session.browserId === browserId) { json(response, 200, { csrf: session.csrf }); return }
        if (sessions.size >= 100) throw new BoardError(429, 'sessions', '本地会话过多，请稍后重试。')
        const id = randomBytes(32).toString('hex')
        const csrf = randomBytes(32).toString('hex')
        sessions.set(id, { csrf, expires: Date.now() + 12 * 3_600_000, browserId })
        response.setHeader('Set-Cookie', `kanban_ui=${id}; HttpOnly; SameSite=Strict; Path=/`)
        json(response, 200, { csrf }); return
      }
      if (!session || session.expires < Date.now() || !browsers.has(session.browserId)) throw new BoardError(401, 'session', '网页会话已失效，正在尝试恢复浏览器认证；若已撤销，请重新配对。')
      const attachmentNavigation = (request.method === 'GET' || request.method === 'HEAD') && /^\/api\/(?:uploads\/[a-f0-9-]{36}|tasks\/[^/]+\/attachments\/[a-f0-9-]{36})$/.test(url.pathname)
      if (!(request.method === 'GET' && url.pathname === '/api/events') && !attachmentNavigation) {
        const csrf = request.headers['x-kanban-csrf']
        if (typeof csrf !== 'string' || Buffer.byteLength(csrf) !== Buffer.byteLength(session.csrf) || !timingSafeEqual(Buffer.from(csrf), Buffer.from(session.csrf))) throw new BoardError(403, 'csrf', '网页请求验证失败，请刷新页面。')
      }
      if (url.pathname === '/api/restart') {
        if (request.method === 'GET') { json(response, 200, { instanceId }); return }
        if (request.method !== 'POST') throw new BoardError(405, 'method', '请求方法不支持。')
        if (Object.keys(await readJson(request, 2000)).length) throw new BoardError(400, 'restart_input', '不接受额外参数。')
        if (restarting) throw new BoardError(409, 'restarting', '服务正在重启，请稍候。')
        if (!options.onRestart) throw new BoardError(503, 'restart_disabled', '当前启动方式不支持重启，请在终端重新运行 npm run dev。')
        restarting = true
        try {
          await options.codex?.prepareRestart()
          try { options.supervisor?.prepareRestart() }
          catch (error) {
            await options.codex?.cancelRestart()
            throw error
          }
        } catch (error) { restarting = false; throw error }
        let scheduled = false
        const restart = () => { if (!scheduled) { scheduled = true; closeSseByBrowser(); setImmediate(options.onRestart!) } }
        response.once('finish', restart)
        response.once('close', restart)
        if (response.destroyed) { restart(); return }
        json(response, 202, { instanceId }); return
      }
      if (url.pathname === '/api/events' && request.method === 'GET') {
        if (restarting) throw new BoardError(503, 'restarting', '服务正在重启，请稍候再连接。')
        if (sseClients.size >= 50) throw new BoardError(429, 'too_many_events', '实时推送连接过多，请关闭多余标签页。')
        response.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store',
          Connection: 'keep-alive',
          'X-Content-Type-Options': 'nosniff',
          'X-Accel-Buffering': 'no',
        })
        response.write(`retry: 3000\nevent: ready\ndata: ${JSON.stringify({ revision: store.snapshot().revision ?? 0 })}\n\n`)
        const client = {
          response,
          sessionId: cookie!,
          browserId: session.browserId,
          heartbeat: setInterval(() => {
            if (response.writableEnded || response.destroyed || !isSseClientValid(client)) {
              closeSseClient(client)
              return
            }
            try { response.write(': ping\n\n') } catch { closeSseClient(client) }
          }, 25_000),
        }
        client.heartbeat.unref?.()
        sseClients.add(client)
        const cleanup = () => closeSseClient(client)
        request.once('close', cleanup)
        response.once('close', cleanup)
        return
      }
      if (restarting && request.method !== 'GET') throw new BoardError(503, 'restarting', '服务正在重启，请稍候再操作。')
      if (url.pathname === '/api/browsers' && request.method === 'GET') {
        json(response, 200, { browsers: browsers.list().map((entry) => ({ ...entry, current: entry.id === session.browserId })), keyStatus: oneTimeKey.status() }); return
      }
      if (url.pathname === '/api/browsers/pairing-key') {
        if (request.method !== 'POST') throw new BoardError(405, 'method', '请求方法不支持。')
        if (origin !== url.origin) throw new BoardError(403, 'origin', '请从当前看板页面重新生成配对码。')
        if (Object.keys(await readJson(request, 2_000)).length) throw new BoardError(400, 'pairing_key_input', '不接受额外参数。')
        json(response, 200, await oneTimeKey.regenerate()); return
      }
      const browserRevoke = /^\/api\/browsers\/([a-f0-9-]{36})$/.exec(url.pathname)
      if (browserRevoke && request.method === 'DELETE') {
        await browsers.revoke(browserRevoke[1])
        for (const [id, entry] of sessions) if (entry.browserId === browserRevoke[1]) sessions.delete(id)
        closeSseByBrowser(browserRevoke[1])
        if (session.browserId === browserRevoke[1]) response.setHeader('Set-Cookie', 'kanban_ui=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0')
        json(response, 200, { ok: true }); return
      }
      if (url.pathname === '/api/board' && request.method === 'GET') { json(response, 200, store.snapshot()); return }
      const codexGlobalModels = url.pathname === '/api/codex/models'
      const codexQueue = url.pathname === '/api/codex/queue'
      const codexSummaries = url.pathname === '/api/codex/summaries'
      const codexModels = /^\/api\/projects\/([^/]+)\/codex\/models$/.exec(url.pathname)
      const codexTask = /^\/api\/tasks\/([^/]+)\/codex\/runs$/.exec(url.pathname)
      const codexPreview = /^\/api\/tasks\/([^/]+)\/codex\/prompt-preview$/.exec(url.pathname)
      const codexAction = /^\/api\/codex\/runs\/([a-f0-9-]{36})\/(stop|refresh|approval)$/.exec(url.pathname)
      if (codexGlobalModels || codexQueue || codexSummaries || codexModels || codexTask || codexPreview || codexAction) {
        if (!options.codex) throw new BoardError(503, 'codex_disabled', 'Codex 会话服务未启用。')
        if (codexSummaries && request.method === 'GET') {
          const acceptance = store.snapshot().tasks.filter((task) => task.status === 'in_acceptance').map((task) => ({
            taskId: task.id,
            eventId: [...task.activity].reverse().find((event) => event.kind === 'review' || event.kind === 'status')?.id ?? String(task.createdAt),
          }))
          json(response, 200, { summaries: options.codex.summaries(), acceptance }); return
        }
        if (codexQueue && request.method === 'GET') {
          json(response, 200, options.codex.queueSnapshot()); return
        }
        if (codexGlobalModels && request.method === 'GET') {
          if ([...url.searchParams.keys()].some((key) => !['projectId', 'taskId', 'refresh'].includes(key))) throw new BoardError(400, 'codex_query', '模型查询参数无效。')
          json(response, 200, {
            models: await options.codex.availableModels({
              projectId: url.searchParams.get('projectId') ?? undefined,
              taskId: url.searchParams.get('taskId') ?? undefined,
              refresh: url.searchParams.get('refresh') === '1',
            }),
          }); return
        }
        if (codexModels && request.method === 'GET') {
          json(response, 200, { models: await options.codex.models(decodeParam(codexModels[1]), url.searchParams.get('taskId') ?? undefined, url.searchParams.get('refresh') === '1') }); return
        }
        if (codexTask) {
          const taskId = decodeParam(codexTask[1])
          if (!store.snapshot().tasks.some((task) => task.id === taskId)) throw new BoardError(404, 'task', '任务不存在。')
          if (request.method === 'GET') { json(response, 200, { runs: options.codex.list(taskId) }); return }
          if (request.method === 'POST') { json(response, 202, await options.codex.start(taskId, await readJson(request, 30_000))); return }
        }
        if (codexPreview) {
          if (request.method !== 'POST') throw new BoardError(405, 'method', '请求方法不支持。')
          const taskId = decodeParam(codexPreview[1])
          json(response, 200, await options.codex.previewPrompt(taskId, await readJson(request, 2_000))); return
        }
        if (codexAction && request.method === 'POST') {
          const body = await readJson(request, 2000)
          if (codexAction[2] === 'approval') {
            const parsed = z.object({ approvalId: z.uuid(), approved: z.boolean() }).strict().safeParse(body)
            if (!parsed.success) throw new BoardError(400, 'codex_approval', '审批参数无效。')
            await options.codex.decide(codexAction[1], parsed.data.approvalId, parsed.data.approved)
          } else {
            if (Object.keys(body).length) throw new BoardError(400, 'codex_input', '不接受额外参数。')
            if (codexAction[2] === 'stop') await options.codex.stop(codexAction[1])
            else await options.codex.refresh(codexAction[1])
          }
          json(response, 200, { ok: true }); return
        }
        throw new BoardError(405, 'method', '请求方法不支持。')
      }
      const supervisorProposal = /^\/api\/supervisor\/proposals\/([a-f0-9-]{36})\/(apply|dismiss)$/.exec(url.pathname)
      const taskReviews = /^\/api\/tasks\/([^/]+)\/reviews$/.exec(url.pathname)
      if (url.pathname === '/api/supervisor' || url.pathname.startsWith('/api/supervisor/') || taskReviews) {
        if (!options.supervisor) throw new BoardError(503, 'supervisor_disabled', '主管 Agent 服务未启用。')
        if (url.pathname === '/api/supervisor' && request.method === 'GET') {
          json(response, 200, options.supervisor.snapshot()); return
        }
        if (url.pathname === '/api/supervisor/config' && request.method === 'PATCH') {
          json(response, 200, await options.supervisor.updateConfig(await readJson(request, 100_000))); return
        }
        if (url.pathname === '/api/supervisor/chat' && request.method === 'POST') {
          json(response, 202, await options.supervisor.chat(await readJson(request, 30_000))); return
        }
        if (url.pathname === '/api/supervisor/read' && request.method === 'POST') {
          if (Object.keys(await readJson(request, 2000)).length) throw new BoardError(400, 'supervisor_input', '不接受额外参数。')
          json(response, 200, await options.supervisor.markRead()); return
        }
        if (url.pathname === '/api/supervisor/reset' && request.method === 'POST') {
          json(response, 200, await options.supervisor.reset(await readJson(request, 2000))); return
        }
        if (supervisorProposal && request.method === 'POST') {
          if (Object.keys(await readJson(request, 2000)).length) throw new BoardError(400, 'supervisor_input', '不接受额外参数。')
          if (supervisorProposal[2] === 'apply') json(response, 200, await options.supervisor.applyProposal(supervisorProposal[1]))
          else json(response, 200, await options.supervisor.dismissProposal(supervisorProposal[1]))
          return
        }
        if (taskReviews) {
          const taskId = decodeParam(taskReviews[1])
          if (!store.snapshot().tasks.some((task) => task.id === taskId)) throw new BoardError(404, 'task', '任务不存在。')
          if (request.method === 'GET') { json(response, 200, { reviews: options.supervisor.listReviews(taskId) }); return }
          if (request.method === 'POST') {
            if (Object.keys(await readJson(request, 2000)).length) throw new BoardError(400, 'review_input', '不接受额外参数。')
            json(response, 202, { review: await options.supervisor.startCodeReview(taskId) }); return
          }
        }
        throw new BoardError(405, 'method', '请求方法不支持。')
      }
      const taskEvidence = /^\/api\/tasks\/([^/]+)\/evidence(?:\/(compare|check|clear))?$/.exec(url.pathname)
      if (taskEvidence && options.codex?.evidence) {
        const board = store.snapshot()
        const task = board.tasks.find((entry) => entry.id === decodeParam(taskEvidence[1]))
        const project = task && taskProject(task, board.projects)
        if (!task || !project) throw new BoardError(404, 'task', '任务不存在。')
        const evidence = options.codex.evidence
        if (!taskEvidence[2] && request.method === 'GET') {
          if (url.search) throw new BoardError(400, 'evidence_query', '快照查询参数无效。')
          json(response, 200, await evidence.summary(task.id, task.projectId, project.path)); return
        }
        if (taskEvidence[2] === 'compare' && request.method === 'GET') {
          const parsed = z.object({ view: z.enum(['initial', 'round']), runId: z.uuid().optional(), path: z.string().min(1).max(4096).optional(), version: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict().safeParse(Object.fromEntries(url.searchParams))
          if (!parsed.success || parsed.data.view === 'round' && !parsed.data.runId || parsed.data.path && !parsed.data.version) throw new BoardError(400, 'evidence_query', '历史差异查询参数无效。')
          const query = parsed.data
          json(response, 200, await evidence.compare(task.id, task.projectId, project.path, query.view, query.runId, query.path, query.version)); return
        }
        if (taskEvidence[2] === 'check' && request.method === 'GET') {
          const parsed = z.object({ id: z.uuid() }).strict().safeParse(Object.fromEntries(url.searchParams))
          if (!parsed.success) throw new BoardError(400, 'evidence_query', '内容版本查询参数无效。')
          json(response, 200, await evidence.checkId(task.id, task.projectId, project.path, parsed.data.id)); return
        }
        if (taskEvidence[2] === 'clear' && request.method === 'POST') {
          const parsed = z.object({ expectedVersion: z.number().int().positive(), expectedRevision: z.string().regex(/^[a-f0-9]{64}$/), operationId: z.uuid(), confirmed: z.literal(true) }).strict().safeParse(await readJson(request, 2000))
          if (url.search || !parsed.success) throw new BoardError(400, 'evidence_input', '请明确确认快照清理范围。')
          if (task.version !== parsed.data.expectedVersion) throw new BoardError(409, 'task_version', '任务已更新，请刷新后重新确认清理。')
          const reviewGuard = () => {
            if (options.supervisor?.listReviews(task.id).some((review) => ['queued', 'running'].includes(review.status))) throw new BoardError(409, 'evidence_active', '任务正在排队审查或审查中，暂不能清理快照。')
          }
          json(response, 200, await options.codex.clearTaskEvidence(task.id, task.projectId, project.path, parsed.data.expectedRevision, parsed.data.operationId, parsed.data.expectedVersion, reviewGuard)); return
        }
        throw new BoardError(405, 'method', '请求方法不支持。')
      }
      const gitBranches = /^\/api\/projects\/([^/]+)\/git\/branches$/.exec(url.pathname)
      if (gitBranches && request.method === 'GET') {
        if ([...url.searchParams.keys()].some((key) => key !== 'taskId')) throw new BoardError(400, 'git_query', '分支查询参数无效。')
        const board = store.snapshot()
        const projectId = decodeParam(gitBranches[1])
        const taskId = url.searchParams.get('taskId')
        const task = taskId === null ? undefined : board.tasks.find((entry) => entry.id === taskId && entry.projectId === projectId)
        if (taskId !== null && !task) throw new BoardError(404, 'task', '任务不存在或不属于此项目。')
        const project = task ? taskProject(task, board.projects) : board.projects.find((entry) => entry.id === projectId)
        if (!project) throw new BoardError(404, 'project', '项目不存在。')
        json(response, 200, await projectGitBranches(project.path)); return
      }
      const gitView = /^\/api\/projects\/([^/]+)\/git$/.exec(url.pathname)
      if (gitView && request.method === 'GET') {
        const board = store.snapshot()
        const projectId = decodeParam(gitView[1])
        const taskId = url.searchParams.get('taskId')
        const task = taskId === null ? undefined : board.tasks.find((entry) => entry.id === taskId && entry.projectId === projectId)
        if (taskId !== null && !task) throw new BoardError(404, 'task', '任务不存在或不属于此项目。')
        const project = task ? taskProject(task, board.projects) : board.projects.find((project) => project.id === projectId)
        if (!project) throw new BoardError(404, 'project', '项目不存在。')
        if (url.searchParams.has('path')) {
          if ([...url.searchParams.keys()].some((key) => !['path', 'mode', 'taskId'].includes(key))) throw new BoardError(400, 'git_query', '差异查询参数无效。')
          json(response, 200, await projectGitPatch(project.path, url.searchParams.get('path')!, url.searchParams.get('mode') as GitMode)); return
        }
        if ([...url.searchParams.keys()].some((key) => key !== 'taskId')) throw new BoardError(400, 'git_query', '差异查询参数无效。')
        const baseline = taskId !== null ? options.codex?.taskGitBaseline?.(taskId) : undefined
        json(response, 200, await projectGitOverview(project.path, baseline)); return
      }
      if (url.pathname === '/api/uploads/orphans' && options.attachments) {
        if (request.method !== 'GET') throw new BoardError(405, 'method', '请求方法不支持。')
        json(response, 200, await options.attachments.inspectOrphans(store.snapshot())); return
      }
      if (url.pathname === '/api/uploads/orphans/sweep' && options.attachments) {
        if (request.method !== 'POST') throw new BoardError(405, 'method', '请求方法不支持。')
        if (Object.keys(await readJson(request, 2_000)).length) throw new BoardError(400, 'sweep_input', '不接受额外参数。')
        json(response, 200, await options.attachments.sweepOrphans(() => store.snapshot())); return
      }
      if (url.pathname === '/api/uploads' && request.method === 'POST' && options.attachments) {
        const name = url.searchParams.get('name') ?? ''
        json(response, 201, await options.attachments.save(request, name, request.headers['content-length'] === undefined ? undefined : Number(request.headers['content-length']))); return
      }
      const preview = /^\/api\/uploads\/([a-f0-9-]{36})$/.exec(url.pathname)
      const download = /^\/api\/tasks\/([^/]+)\/attachments\/([a-f0-9-]{36})$/.exec(url.pathname)
      if ((preview || download) && (request.method === 'GET' || request.method === 'HEAD') && options.attachments) {
        if (download && !store.snapshot().tasks.find((task) => task.id === decodeParam(download[1]))?.attachments?.some((attachment) => attachment.id === download[2])) throw new BoardError(404, 'attachment', '任务附件不存在。')
        await options.attachments.download(preview ? preview[1] : download![2], url.searchParams.get('inline') === '1', request, response); return
      }
      if (url.pathname === '/api/agents') {
        if (!options.agents) throw new BoardError(503, 'mcp_disabled', 'Agent 工具尚未配置。')
        if (request.method === 'GET') { json(response, 200, { agents: options.agents.list() }); return }
        if (request.method === 'POST') {
          const parsed = z.object({ label: z.string().trim().min(1).max(60), projectIds: z.array(z.string().min(1).max(100)).min(1).max(100) }).strict().safeParse(await readJson(request, 10_000))
          if (!parsed.success || parsed.data.projectIds.some((id) => !store.snapshot().projects.some((project) => project.id === id))) throw new BoardError(400, 'scope', '请填写名称并选择已有项目。')
          json(response, 201, await options.agents.issue(parsed.data.label, parsed.data.projectIds)); return
        }
        throw new BoardError(405, 'method', '请求方法不支持。')
      }
      const agentRevoke = /^\/api\/agents\/([a-f0-9-]{36})$/.exec(url.pathname)
      if (agentRevoke) {
        if (!options.agents) throw new BoardError(503, 'mcp_disabled', 'Agent 工具尚未配置。')
        if (request.method !== 'DELETE') throw new BoardError(405, 'method', '请求方法不支持。')
        const revoked = await options.agents.revoke(agentRevoke[1])
        if (!revoked) throw new BoardError(404, 'agent_not_found', '凭证不存在或已撤销。')
        json(response, 200, { revoked: true }); return
      }
      const taskChecklistToggle = /^\/api\/tasks\/([^/]+)\/checklist\/([^/]+)\/toggle$/.exec(url.pathname)
      if (taskChecklistToggle) {
        if (request.method !== 'POST') throw new BoardError(405, 'method', '请求方法不支持。')
        const board = await handleToggleChecklist({ store, codex: options.codex, supervisor: options.supervisor }, decodeParam(taskChecklistToggle[1]), decodeParam(taskChecklistToggle[2]), await readJson(request, 2_000))
        json(response, 200, board); return
      }
      if (url.pathname === '/api/trash/empty') {
        if (request.method !== 'POST') throw new BoardError(405, 'method', '请求方法不支持。')
        const ctx = { store, codex: options.codex, supervisor: options.supervisor }
        json(response, 200, await handleEmptyTrash(ctx, await readJson(request, 2_000))); return
      }
      const taskAction = /^\/api\/tasks\/([^/]+)\/(comments|coordination|transition|trash|restore|purge)$/.exec(url.pathname)
      if (taskAction) {
        if (request.method !== 'POST') throw new BoardError(405, 'method', '请求方法不支持。')
        const taskId = decodeParam(taskAction[1])
        const ctx = { store, codex: options.codex, supervisor: options.supervisor }
        const body = await readJson(request, taskAction[2] === 'coordination' ? 300_000 : 20_000)
        const board = taskAction[2] === 'coordination'
          ? await handleUpdateCoordination(ctx, taskId, body)
          : taskAction[2] === 'comments'
          ? await handleAddComment(ctx, taskId, body)
          : taskAction[2] === 'transition'
            ? await handleTaskTransition(ctx, taskId, body)
            : taskAction[2] === 'trash'
              ? await handleTrashTask(ctx, taskId, body)
              : taskAction[2] === 'restore'
                ? await handleRestoreTask(ctx, taskId, body)
                : await handlePurgeTask(ctx, taskId, body)
        json(response, 200, board); return
      }
      const projectAction = /^\/api\/projects\/([^/]+)\/(trash|restore|purge)$/.exec(url.pathname)
      if (projectAction) {
        if (request.method !== 'POST') throw new BoardError(405, 'method', '请求方法不支持。')
        const projectId = decodeParam(projectAction[1])
        const ctx = { store, codex: options.codex, supervisor: options.supervisor }
        const body = await readJson(request, 20_000)
        const board = projectAction[2] === 'trash'
          ? await handleTrashProject(ctx, projectId, body)
          : projectAction[2] === 'restore'
            ? await handleRestoreProject(ctx, projectId, body)
            : await handlePurgeProject(ctx, projectId, body)
        json(response, 200, board); return
      }
      if ((url.pathname === '/api/board' && request.method === 'PUT') || (url.pathname === '/api/import' && request.method === 'POST')) {
        const body = await readJson(request)
        if (!Number.isSafeInteger(body.expectedRevision) || Number(body.expectedRevision) < 0) throw new BoardError(400, 'revision', '缺少有效台账版本。')
        if (typeof body.operationId !== 'string' || !/^[\da-f-]{36}$/i.test(body.operationId)) throw new BoardError(400, 'operation', '缺少有效操作标识。')
        const isImport = url.pathname === '/api/import'
        if (options.attachments) {
          let input: BoardData
          try { input = validateBoard(body.board) } catch { throw new BoardError(400, 'invalid_board', '台账格式无效，修改未保存。') }
          await options.attachments.verify(input, isImport ? undefined : store.snapshot())
        }
        const enteredReview: string[] = []
        const board = await store.replace(Number(body.expectedRevision), body.board, isImport, body.operationId, (current, next) => {
          options.codex?.assertBoardMutation(current, next)
          if (!isImport) {
            assertProjectCanBeTrashed(current, next)
            options.supervisor?.assertBoardMutation(current, next)
            const previousById = new Map([...current.tasks, ...(current.trashedTasks ?? [])].map((task) => [task.id, task]))
            for (const task of [...next.tasks, ...(next.trashedTasks ?? [])]) {
              const previous = previousById.get(task.id)
              if (previous) assertOrdinaryTaskMove(previous.status, task.status)
            }
          }
          if (!isImport && options.supervisor) {
            enteredReview.length = 0
            for (const task of next.tasks) {
              if (task.status !== 'in_review') continue
              const previous = current.tasks.find((entry) => entry.id === task.id)
              if (previous && previous.status !== 'in_review') enteredReview.push(task.id)
            }
          }
        })
        if (!isImport && options.supervisor) {
          for (const taskId of enteredReview) options.supervisor.maybeAutoStartReview(taskId)
        }
        json(response, 200, board); return
      }
      json(response, 404, { error: 'not_found', message: '接口不存在。' })
    } catch (error) {
      if (!response.headersSent) json(response, error instanceof BoardError ? error.status : 500, { error: error instanceof BoardError ? error.code : 'server_error', message: error instanceof BoardError ? error.message : '本地服务操作失败，修改未保存。' })
      else response.end()
    }
  })
  server.once('close', () => {
    closeSseByBrowser()
    for (const unsubscribe of unsubscribers) unsubscribe()
  })
  return server
}
