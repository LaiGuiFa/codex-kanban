import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { BoardError, type BoardStore } from './store.ts'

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

export function createBoardServer(store: BoardStore, fallback?: (request: IncomingMessage, response: ServerResponse) => void) {
  const sessions = new Map<string, { csrf: string; expires: number }>()
  return createServer(async (request, response) => {
    try {
      const port = (response.socket?.address() as { port?: number }).port
      const hosts = [`127.0.0.1:${port}`, `localhost:${port}`]
      if (!hosts.includes(request.headers.host ?? '')) throw new BoardError(403, 'host', '拒绝非本地来源。')
      const origin = request.headers.origin
      if ((origin && origin !== `http://${request.headers.host}`) || request.headers['sec-fetch-site'] === 'cross-site') throw new BoardError(403, 'origin', '拒绝跨来源访问。')
      const url = new URL(request.url ?? '/', `http://${request.headers.host}`)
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
      if ((url.pathname === '/api/board' && request.method === 'PUT') || (url.pathname === '/api/import' && request.method === 'POST')) {
        const body = await readJson(request)
        if (!Number.isSafeInteger(body.expectedRevision) || Number(body.expectedRevision) < 0) throw new BoardError(400, 'revision', '缺少有效台账版本。')
        if (typeof body.operationId !== 'string' || !/^[\da-f-]{36}$/i.test(body.operationId)) throw new BoardError(400, 'operation', '缺少有效操作标识。')
        const board = await store.replace(Number(body.expectedRevision), body.board, url.pathname === '/api/import', body.operationId)
        json(response, 200, board); return
      }
      json(response, 404, { error: 'not_found', message: '接口不存在。' })
    } catch (error) {
      if (!response.headersSent) json(response, error instanceof BoardError ? error.status : 500, { error: error instanceof BoardError ? error.code : 'server_error', message: error instanceof BoardError ? error.message : '本地服务操作失败，修改未保存。' })
      else response.end()
    }
  })
}
