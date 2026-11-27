export interface ServerEventMap {
  board: { revision: number }
  codex: { taskId?: string; runId?: string; status?: string }
  supervisor: { unreadCount: number; busy: boolean; reviewTaskId?: string }
  status: { live: boolean }
}

type EventKind = keyof ServerEventMap
type Listener<K extends EventKind> = (payload: ServerEventMap[K]) => void

const listeners: { [K in EventKind]: Set<Listener<K>> } = {
  board: new Set(),
  codex: new Set(),
  supervisor: new Set(),
  status: new Set(),
}

let source: EventSource | null = null
let reconnectTimer: ReturnType<typeof setTimeout> | null = null
let reconnectDelay = 1_000
let enabled = false
let live = false

function clearReconnectTimer() {
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }
}

function scheduleReconnect() {
  if (!enabled || reconnectTimer !== null) return
  const delay = reconnectDelay
  reconnectDelay = Math.min(reconnectDelay * 2, 30_000)
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    if (enabled && !source) openSource()
  }, delay)
}

function emit<K extends EventKind>(kind: K, payload: ServerEventMap[K]) {
  for (const listener of listeners[kind]) {
    try { listener(payload) } catch { /* 忽略单个订阅方异常 */ }
  }
}

function setLive(next: boolean) {
  if (live === next) return
  live = next
  emit('status', { live })
}

function parseJson<T>(raw: string): T | undefined {
  try { return JSON.parse(raw) as T } catch { return undefined }
}

function openSource() {
  if (source || !enabled || typeof EventSource === 'undefined') return
  clearReconnectTimer()
  const es = new EventSource('/api/events')
  source = es
  es.addEventListener('ready', (event) => {
    reconnectDelay = 1_000
    setLive(true)
    const data = parseJson<{ revision?: number }>((event as MessageEvent<string>).data)
    if (typeof data?.revision === 'number') emit('board', { revision: data.revision })
  })
  es.addEventListener('board', (event) => {
    setLive(true)
    const data = parseJson<ServerEventMap['board']>((event as MessageEvent<string>).data)
    if (data && typeof data.revision === 'number') emit('board', data)
  })
  es.addEventListener('codex', (event) => {
    setLive(true)
    const data = parseJson<ServerEventMap['codex']>((event as MessageEvent<string>).data)
    if (data) emit('codex', data)
  })
  es.addEventListener('supervisor', (event) => {
    setLive(true)
    const data = parseJson<ServerEventMap['supervisor']>((event as MessageEvent<string>).data)
    if (data) emit('supervisor', data)
  })
  es.onerror = () => {
    setLive(false)
    // 401/503 等非 200 响应会使 EventSource 永久进入 CLOSED 状态；主动释放并按退避重建，避免实时推送永久失效。
    if (es.readyState === EventSource.CLOSED) {
      es.close()
      if (source === es) source = null
      scheduleReconnect()
    }
  }
}

function closeSource() {
  clearReconnectTimer()
  if (source) {
    source.close()
    source = null
  }
  setLive(false)
}

export function setServerEventsEnabled(next: boolean) {
  if (enabled === next) return
  enabled = next
  reconnectDelay = 1_000
  if (enabled) openSource()
  else closeSource()
}

export function notifySessionRefreshed() {
  if (!enabled || live) return
  reconnectDelay = 1_000
  clearReconnectTimer()
  if (source && source.readyState === EventSource.CLOSED) {
    source.close()
    source = null
  }
  if (!source) openSource()
}

export function isSseLive(): boolean {
  return live
}

export function onServerEvent<K extends EventKind>(kind: K, listener: Listener<K>): () => void {
  listeners[kind].add(listener)
  return () => { listeners[kind].delete(listener) }
}
