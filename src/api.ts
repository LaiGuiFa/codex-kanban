import { validateBoard, type BoardData } from './data'

let session: Promise<string> | undefined
export class BoardRequestError extends Error {
  status: number
  constructor(status: number, message: string) { super(message); this.status = status }
}
async function csrf(): Promise<string> {
  session ??= fetch('/api/session', { credentials: 'same-origin', signal: AbortSignal.timeout(15_000) }).then(async (response) => {
    if (!response.ok) throw new Error('无法建立本地服务连接。')
    return (await response.json() as { csrf: string }).csrf
  }).catch((error) => { session = undefined; throw error })
  return session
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
  if (!response.ok) {
    const value = await response.json().catch(() => ({})) as { message?: string }
    if (response.status === 401) session = undefined
    throw new BoardRequestError(response.status, value.message ?? '本地服务请求失败。')
  }
  return validateBoard(await response.json())
}
