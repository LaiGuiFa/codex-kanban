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
  session ??= fetch('/api/session', { credentials: 'same-origin', headers: { 'X-Kanban-UI-Key': sessionStorage.getItem('kanban-ui-key') ?? '' }, signal: AbortSignal.timeout(15_000) }).then(async (response) => {
    const value = await readServiceJson(response)
    if (!response.ok) throw new Error(value?.message ?? '无法建立本地服务连接。')
    if (typeof value?.csrf !== 'string' || !value.csrf) throw new Error('本地服务会话响应无效，请重新打开完整配对地址。')
    return value.csrf as string
  }).catch((error) => { session = undefined; throw error })
  return session
}

export async function serviceRequest(path: string, method = 'GET', body?: unknown) {
  const token = await csrf()
  const response = await fetch(path, { method, credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Kanban-CSRF': token }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15_000) })
  const value = await readServiceJson(response)
  if (!response.ok) { if (response.status === 401) session = undefined; throw new BoardRequestError(response.status, value.message ?? '本地服务请求失败。') }
  return value
}

export async function uploadAttachment(file: File): Promise<Attachment> {
  const token = await csrf()
  const response = await fetch(`/api/uploads?name=${encodeURIComponent(file.name)}`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/octet-stream', 'X-Kanban-CSRF': token }, body: file, signal: AbortSignal.timeout(60_000) })
  const value = await readServiceJson(response)
  if (!response.ok) throw new BoardRequestError(response.status, value.message ?? '附件上传失败。')
  return value as Attachment
}

export async function boardRequest(path = '/api/board', body?: unknown): Promise<BoardData> {
  const token = await csrf()
  const response = await fetch(path, {
    method: body === undefined ? 'GET' : path === '/api/import' ? 'POST' : 'PUT',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-Kanban-CSRF': token },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  })
  const value = await readServiceJson(response)
  if (!response.ok) {
    if (response.status === 401) session = undefined
    throw new BoardRequestError(response.status, value.message ?? '本地服务请求失败。')
  }
  return validateBoard(value)
}
