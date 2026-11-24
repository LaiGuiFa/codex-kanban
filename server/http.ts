import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { BoardError, type BoardStore } from './store.ts'
import type { AgentRegistry } from './agents.ts'
import { handleMcp } from './mcp.ts'
import { z } from 'zod'
import type { AttachmentStore } from './attachments.ts'
import { validateBoard } from '../src/data.ts'
import { projectGitOverview, projectGitPatch } from './git.ts'
import type { GitMode } from '../src/git-types.ts'
import type { CodexService } from './codex.ts'

interface ServiceOptions { uiKey: string; agents?: AgentRegistry; attachments?: AttachmentStore; codex?: CodexService }

export function json(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
  response.end(JSON.stringify(value))
}

export async function readJson(request: IncomingMessage, limit = 5_000_000): Promise<Record<string, unknown>> {
  if (!request.headers['content-type']?.startsWith('application/json')) throw new BoardError(415, 'content_type', '请使用 JSON 请求。')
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

export function createBoardServer(store: BoardStore, fallback?: (request: IncomingMessage, response: ServerResponse) => void, options: ServiceOptions = { uiKey: randomBytes(32).toString('hex') }) {
  const sessions = new Map<string, { csrf: string; expires: number }>()
  return createServer(async (request, response) => {
    try {
      const port = (response.socket?.address() as { port?: number }).port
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
        if (request.method !== 'POST') { response.writeHead(405, { Allow: 'POST' }); response.end(); return }
        await handleMcp(request, response, await readJson(request, 1_000_000), store, actor, options.attachments)
        return
      }
      if (!url.pathname.startsWith('/api/')) {
        if (fallback) { fallback(request, response); return }
        json(response, 404, { error: 'not_found' }); return
      }
      if (request.headers.authorization) throw new BoardError(403, 'human_only', '网页接口不接受 agent 凭证。')
      const cookie = request.headers.cookie?.split(';').map((part) => part.trim()).find((part) => part.startsWith('kanban_ui='))?.slice(10)
      const session = cookie ? sessions.get(cookie) : undefined
      if (url.pathname === '/api/session' && request.method === 'GET') {
        for (const [id, entry] of sessions) if (entry.expires < Date.now()) sessions.delete(id)
        if (session && session.expires > Date.now()) { json(response, 200, { csrf: session.csrf }); return }
        const key = request.headers['x-kanban-ui-key']
        if (typeof key !== 'string' || key.length !== options.uiKey.length || !timingSafeEqual(Buffer.from(key), Buffer.from(options.uiKey))) throw new BoardError(401, 'pairing', '首次打开或服务重启后，请使用服务启动时显示的完整配对地址。')
        if (sessions.size >= 100) throw new BoardError(429, 'sessions', '本地会话过多，请稍后重试。')
        const id = randomBytes(32).toString('hex')
        const csrf = randomBytes(32).toString('hex')
        sessions.set(id, { csrf, expires: Date.now() + 12 * 3_600_000 })
        response.setHeader('Set-Cookie', `kanban_ui=${id}; HttpOnly; SameSite=Strict; Path=/`)
        json(response, 200, { csrf }); return
      }
      if (!session || session.expires < Date.now()) throw new BoardError(401, 'session', '网页会话已失效，请刷新页面。')
      if (request.method !== 'GET') {
        const csrf = request.headers['x-kanban-csrf']
        if (typeof csrf !== 'string' || csrf.length !== session.csrf.length || !timingSafeEqual(Buffer.from(csrf), Buffer.from(session.csrf))) throw new BoardError(403, 'csrf', '网页请求验证失败，请刷新页面。')
      }
      if (url.pathname === '/api/board' && request.method === 'GET') { json(response, 200, store.snapshot()); return }
      const codexModels = /^\/api\/projects\/([^/]+)\/codex\/models$/.exec(url.pathname)
      const codexTask = /^\/api\/tasks\/([^/]+)\/codex\/runs$/.exec(url.pathname)
      const codexAction = /^\/api\/codex\/runs\/([a-f0-9-]{36})\/(stop|refresh|approval)$/.exec(url.pathname)
      if (codexModels || codexTask || codexAction) {
        if (!options.codex) throw new BoardError(503, 'codex_disabled', 'Codex 会话服务未启用。')
        if (codexModels && request.method === 'GET') { json(response, 200, { models: await options.codex.models(decodeURIComponent(codexModels[1])) }); return }
        if (codexTask) {
          const taskId = decodeURIComponent(codexTask[1])
          if (!store.snapshot().tasks.some((task) => task.id === taskId)) throw new BoardError(404, 'task', '任务不存在。')
          if (request.method === 'GET') { json(response, 200, { runs: options.codex.list(taskId) }); return }
          if (request.method === 'POST') { json(response, 202, await options.codex.start(taskId, await readJson(request, 30_000))); return }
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
      const gitView = /^\/api\/projects\/([^/]+)\/git$/.exec(url.pathname)
      if (gitView && request.method === 'GET') {
        const project = store.snapshot().projects.find((project) => project.id === decodeURIComponent(gitView[1]))
        if (!project) throw new BoardError(404, 'project', '项目不存在。')
        if (url.searchParams.has('path')) {
          if ([...url.searchParams.keys()].some((key) => key !== 'path' && key !== 'mode')) throw new BoardError(400, 'git_query', '差异查询参数无效。')
          json(response, 200, await projectGitPatch(project.path, url.searchParams.get('path')!, url.searchParams.get('mode') as GitMode)); return
        }
        if ([...url.searchParams.keys()].length) throw new BoardError(400, 'git_query', '差异查询参数无效。')
        json(response, 200, await projectGitOverview(project.path)); return
      }
      if (url.pathname === '/api/uploads' && request.method === 'POST' && options.attachments) {
        const name = url.searchParams.get('name') ?? ''
        json(response, 201, await options.attachments.save(request, name, request.headers['content-length'] === undefined ? undefined : Number(request.headers['content-length']))); return
      }
      const preview = /^\/api\/uploads\/([a-f0-9-]{36})$/.exec(url.pathname)
      const download = /^\/api\/tasks\/([^/]+)\/attachments\/([a-f0-9-]{36})$/.exec(url.pathname)
      if ((preview || download) && (request.method === 'GET' || request.method === 'HEAD') && options.attachments) {
        if (download && !store.snapshot().tasks.find((task) => task.id === decodeURIComponent(download[1]))?.attachments?.some((attachment) => attachment.id === download[2])) throw new BoardError(404, 'attachment', '任务附件不存在。')
        await options.attachments.download(preview ? preview[1] : download![2], url.searchParams.get('inline') === '1', request, response); return
      }
      if (url.pathname === '/api/agents' && options.agents) {
        if (request.method === 'GET') { json(response, 200, { agents: options.agents.list() }); return }
        if (request.method === 'POST') {
          const parsed = z.object({ label: z.string().trim().min(1).max(60), projectIds: z.array(z.string().min(1)).min(1).max(100) }).strict().safeParse(await readJson(request))
          if (!parsed.success || parsed.data.projectIds.some((id) => !store.snapshot().projects.some((project) => project.id === id))) throw new BoardError(400, 'scope', '请填写名称并选择已有项目。')
          json(response, 201, await options.agents.issue(parsed.data.label, parsed.data.projectIds)); return
        }
      }
      if (url.pathname.startsWith('/api/agents/') && request.method === 'DELETE' && options.agents) {
        await options.agents.revoke(url.pathname.slice('/api/agents/'.length))
        json(response, 200, { revoked: true }); return
      }
      if ((url.pathname === '/api/board' && request.method === 'PUT') || (url.pathname === '/api/import' && request.method === 'POST')) {
        const body = await readJson(request)
        if (!Number.isSafeInteger(body.expectedRevision) || Number(body.expectedRevision) < 0) throw new BoardError(400, 'revision', '缺少有效台账版本。')
        if (typeof body.operationId !== 'string' || !/^[\da-f-]{36}$/i.test(body.operationId)) throw new BoardError(400, 'operation', '缺少有效操作标识。')
        if (options.attachments) {
          let input
          try { input = validateBoard(body.board) } catch { throw new BoardError(400, 'invalid_board', '台账格式无效，修改未保存。') }
          await options.attachments.verify(input)
        }
        const board = await store.replace(Number(body.expectedRevision), body.board, url.pathname === '/api/import', body.operationId, options.codex ? (current, next) => options.codex!.assertBoardMutation(current, next) : undefined)
        json(response, 200, board); return
      }
      json(response, 404, { error: 'not_found', message: '接口不存在。' })
    } catch (error) {
      if (!response.headersSent) json(response, error instanceof BoardError ? error.status : 500, { error: error instanceof BoardError ? error.code : 'server_error', message: error instanceof BoardError ? error.message : '本地服务操作失败，修改未保存。' })
      else response.end()
    }
  })
}
