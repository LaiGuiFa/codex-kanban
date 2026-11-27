import { validateBoard, type BoardData, type Attachment } from './data'
import { readServiceJson } from './api-response'
import { notifySessionRefreshed } from './sse'

export type PairingKeyStatus = 'available' | 'used' | 'invalidated'

let session: Promise<string> | undefined

export class BoardRequestError extends Error {
  status: number
  code?: string
  keyStatus?: PairingKeyStatus
  constructor(status: number, message: string, code?: string, keyStatus?: PairingKeyStatus) {
    super(message)
    this.status = status
    this.code = code
    this.keyStatus = keyStatus
  }
}

function parseKeyStatus(value: unknown, code?: string): PairingKeyStatus | undefined {
  if (value === 'available' || value === 'used' || value === 'invalidated') return value
  if (code === 'pairing_used') return 'used'
  if (code === 'pairing_invalidated') return 'invalidated'
  return undefined
}

async function csrf(): Promise<string> {
  const browserKey = localStorage.getItem('kanban-browser-key')
  session ??= fetch('/api/session', {
    credentials: 'same-origin',
    headers: browserKey ? { 'X-Kanban-Browser-Key': browserKey } : {},
    signal: AbortSignal.timeout(15_000),
  }).then(async (response) => {
    const value = await readServiceJson(response)
    if (!response.ok) {
      if (response.status === 401 && browserKey && localStorage.getItem('kanban-browser-key') === browserKey) {
        localStorage.removeItem('kanban-browser-key')
      }
      const code = typeof value?.error === 'string' ? value.error : undefined
      throw new BoardRequestError(
        response.status,
        value?.message ?? '无法建立本地服务连接。',
        code,
        parseKeyStatus(value?.keyStatus, code),
      )
    }
    if (typeof value?.csrf !== 'string' || !value.csrf) throw new Error('本地服务会话响应无效，请刷新页面重试。')
    notifySessionRefreshed()
    return value.csrf as string
  }).catch((error) => { session = undefined; throw error })
  return session
}

async function authenticatedFetch(path: string, init: RequestInit = {}) {
  const send = async () => {
    const token = await csrf()
    const headers = new Headers(init.headers)
    headers.set('X-Kanban-CSRF', token)
    return fetch(path, { ...init, credentials: 'same-origin', headers, signal: init.signal ?? AbortSignal.timeout(15_000) })
  }
  let response = await send()
  const staleCsrf = response.status === 403 && (await response.clone().json().catch(() => undefined))?.error === 'csrf'
  if (response.status === 401 || staleCsrf) {
    session = undefined
    // 认证失败均在操作前返回；仅重试失效会话或跨标签页过期的 CSRF，不重试其他拒绝。
    if (localStorage.getItem('kanban-browser-key')) response = await send()
  }
  return response
}

export function forgetBrowserAuthentication() {
  localStorage.removeItem('kanban-browser-key')
  session = undefined
}

export async function redeemOneTimeKey(key: string): Promise<void> {
  const response = await fetch('/api/pairing', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key }),
    signal: AbortSignal.timeout(15_000),
  })
  const value = await readServiceJson(response)
  if (!response.ok) {
    const code = typeof value?.error === 'string' ? value.error : undefined
    throw new BoardRequestError(
      response.status,
      value?.message ?? '配对失败，请核对配对码。',
      code,
      parseKeyStatus(value?.keyStatus, code),
    )
  }
  if (typeof value?.browserKey !== 'string' || !/^[a-f0-9]{64}$/.test(value.browserKey) || typeof value?.csrf !== 'string' || !value.csrf) {
    throw new Error('配对响应无效，请刷新页面重试。')
  }
  try { localStorage.setItem('kanban-browser-key', value.browserKey) }
  catch { throw new Error('浏览器不允许保存认证，请允许此站点使用本地存储后重试。') }
  session = Promise.resolve(value.csrf)
  notifySessionRefreshed()
}

export async function serviceRequest(path: string, method = 'GET', body?: unknown) {
  const response = await authenticatedFetch(path, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  const value = await readServiceJson(response)
  if (!response.ok) {
    if (response.status === 401) session = undefined
    throw new BoardRequestError(response.status, value.message ?? '本地服务请求失败。', typeof value.error === 'string' ? value.error : undefined)
  }
  return value
}

export async function restartService(): Promise<void> {
  const { instanceId } = await serviceRequest('/api/restart', 'POST', {})
  if (typeof instanceId !== 'string' || !instanceId) throw new Error('重启响应无效，请刷新页面确认服务状态。')
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 500))
    try {
      const current = await serviceRequest('/api/restart')
      // 必须等到新进程响应，避免旧进程退出前被误判为已经重启。
      if (typeof current.instanceId === 'string' && current.instanceId && current.instanceId !== instanceId) {
        await boardRequest()
        return
      }
    } catch { /* 服务切换期间连接暂时断开，继续等待并自动恢复浏览器认证。 */ }
  }
  throw new Error('重启后未能在 60 秒内恢复连接，请查看服务终端，并刷新页面重试。')
}

export async function uploadAttachment(file: File): Promise<Attachment> {
  const response = await authenticatedFetch(`/api/uploads?name=${encodeURIComponent(file.name)}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file, signal: AbortSignal.timeout(60_000) })
  const value = await readServiceJson(response)
  if (!response.ok) throw new BoardRequestError(response.status, value.message ?? '附件上传失败。', typeof value.error === 'string' ? value.error : undefined)
  return value as Attachment
}

export async function boardRequest(path = '/api/board', body?: unknown): Promise<BoardData> {
  const response = await authenticatedFetch(path, {
    method: body === undefined ? 'GET' : path === '/api/import' ? 'POST' : 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const value = await readServiceJson(response)
  if (!response.ok) {
    if (response.status === 401) session = undefined
    throw new BoardRequestError(response.status, value.message ?? '本地服务请求失败。', typeof value.error === 'string' ? value.error : undefined)
  }
  return validateBoard(value)
}

export async function taskActionRequest(path: string, body: Record<string, unknown>): Promise<BoardData> {
  const response = await authenticatedFetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const value = await readServiceJson(response)
  if (!response.ok) {
    if (response.status === 401) session = undefined
    throw new BoardRequestError(response.status, value.message ?? '本地服务请求失败。', typeof value.error === 'string' ? value.error : undefined)
  }
  return validateBoard(value)
}
