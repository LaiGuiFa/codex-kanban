import { validateBoard, type BoardData, type Attachment } from './data'
import { readServiceJson } from './api-response'

let session: Promise<string> | undefined
function capturePairing() {
  const pairing = new URLSearchParams(location.hash.slice(1)).get('pair')
  if (pairing) { sessionStorage.setItem('kanban-ui-key', pairing); history.replaceState(null, '', location.pathname + location.search); session = undefined }
}
capturePairing()
window.addEventListener('hashchange', capturePairing)
export class BoardRequestError extends Error {
  status: number
  constructor(status: number, message: string) { super(message); this.status = status }
}
async function csrf(): Promise<string> {
  const pairing = sessionStorage.getItem('kanban-ui-key')
  const browserKey = localStorage.getItem('kanban-browser-key')
  session ??= fetch('/api/session', { credentials: 'same-origin', headers: pairing ? { 'X-Kanban-UI-Key': pairing } : { 'X-Kanban-Browser-Key': browserKey ?? '' }, signal: AbortSignal.timeout(15_000) }).then(async (response) => {
    const value = await readServiceJson(response)
    if (!response.ok) {
      if (response.status === 401) {
        if (pairing) sessionStorage.removeItem('kanban-ui-key')
        else if (localStorage.getItem('kanban-browser-key') === browserKey) localStorage.removeItem('kanban-browser-key')
      }
      throw new Error(value?.message ?? '无法建立本地服务连接。')
    }
    if (typeof value?.csrf !== 'string' || !value.csrf) throw new Error('本地服务会话响应无效，请重新打开完整配对地址。')
    if (typeof value.browserKey === 'string') {
      try { localStorage.setItem('kanban-browser-key', value.browserKey) }
      catch { throw new Error('浏览器不允许保存认证，请允许此站点使用本地存储后重新配对。') }
      sessionStorage.removeItem('kanban-ui-key')
    }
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
  sessionStorage.removeItem('kanban-ui-key')
  session = undefined
}

export async function requestPairingAddress(): Promise<string> {
  const response = await fetch('/api/pairing/request', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(15_000) })
  const value = await readServiceJson(response)
  if (!response.ok) throw new BoardRequestError(response.status, value.message ?? '获取配对地址失败。')
  return value.message
}

export async function serviceRequest(path: string, method = 'GET', body?: unknown) {
  const response = await authenticatedFetch(path, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  const value = await readServiceJson(response)
  if (!response.ok) { if (response.status === 401) session = undefined; throw new BoardRequestError(response.status, value.message ?? '本地服务请求失败。') }
  return value
}

export async function uploadAttachment(file: File): Promise<Attachment> {
  const response = await authenticatedFetch(`/api/uploads?name=${encodeURIComponent(file.name)}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file, signal: AbortSignal.timeout(60_000) })
  const value = await readServiceJson(response)
  if (!response.ok) throw new BoardRequestError(response.status, value.message ?? '附件上传失败。')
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
    throw new BoardRequestError(response.status, value.message ?? '本地服务请求失败。')
  }
  return validateBoard(value)
}
