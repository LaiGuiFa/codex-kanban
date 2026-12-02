import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { access, readdir, stat } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { createInterface } from 'node:readline'

// JSON-RPC 边界；业务层会在发送任务前核验返回的目录和权限。
export interface RpcMessage { id?: number | string; method?: string; params?: Record<string, any>; result?: any; error?: { message: string } }
export interface CodexConnection {
  request(method: string, params: Record<string, unknown>): Promise<any>
  respond(id: number | string, result: unknown): void
  reject(id: number | string): void
  close(): Promise<void>
}
export type CodexConnector = (cwd: string, onMessage: (message: RpcMessage) => void, onFailure: (error: Error) => void) => Promise<CodexConnection>

async function executable(): Promise<{ command: string; args: string[] }> {
  // 不经过 shell，不下载 npx 包，也不回退到 codex exec。
  for (const directory of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    const command = join(directory, process.platform === 'win32' ? 'codex.exe' : 'codex')
    try { if ((await stat(command)).isFile()) return { command, args: [] } } catch { /* 继续查找已安装版本。 */ }
  }
  if (process.platform === 'win32') {
    const launcher = join(process.env.APPDATA ?? '', 'npm/node_modules/@openai/codex/bin/codex.js')
    try { await access(launcher); return { command: process.execPath, args: [launcher] } } catch { /* 尝试桌面版附带程序。 */ }
    const base = join(process.env.LOCALAPPDATA ?? '', 'OpenAI/Codex/bin')
    const entries = await readdir(base, { withFileTypes: true }).catch(() => [])
    const candidates = await Promise.all(entries.filter((entry) => entry.isDirectory()).map(async (entry) => {
      const command = join(base, entry.name, 'codex.exe')
      return { command, modified: await stat(command).then((file) => file.mtimeMs).catch(() => 0) }
    }))
    const newest = candidates.filter((entry) => entry.modified).sort((a, b) => b.modified - a.modified)[0]
    if (newest) return { command: newest.command, args: [] }
  }
  throw new Error('未找到本机 Codex。请安装并登录 Codex，服务不会自动安装或调用 codex exec。')
}

export class CodexRpc implements CodexConnection {
  private child: ChildProcessWithoutNullStreams
  private pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  private nextId = 0
  private closed = false
  private stopped: Promise<void>

  private constructor(command: string, args: string[], cwd: string, onMessage: (message: RpcMessage) => void, onFailure: (error: Error) => void) {
    this.child = spawn(command, args, { cwd, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    this.stopped = new Promise((resolve) => this.child.once('close', () => resolve()))
    const lines = createInterface({ input: this.child.stdout })
    const fail = (error: Error) => {
      for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(error) }
      this.pending.clear()
      if (!this.closed) { this.closed = true; onFailure(error); this.child.kill() }
    }
    this.child.once('error', () => fail(new Error('无法启动 Codex App Server，请检查本机安装。')))
    this.child.once('exit', () => { lines.close(); fail(new Error('Codex App Server 连接已断开；不会自动重发任务。')) })
    this.child.stdin.on('error', () => fail(new Error('Codex App Server 输入通道已断开。')))
    this.child.stderr.on('data', () => { /* 消费诊断流，避免阻塞；不向网页泄露原始环境和凭证。 */ })
    lines.on('line', (line) => {
      if (line.length > 4 * 1024 * 1024) { fail(new Error('Codex 响应过大，已断开连接。')); return }
      let message: RpcMessage
      try {
        const parsed: unknown = JSON.parse(line)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error()
        message = parsed as RpcMessage
      } catch { fail(new Error('Codex 返回了无效协议消息。')); return }
      if (message.method) { onMessage(message); return }
      const waiter = typeof message.id === 'number' ? this.pending.get(message.id) : undefined
      if (!waiter) return
      clearTimeout(waiter.timer); this.pending.delete(message.id as number)
      if (message.error) waiter.reject(new Error(String(message.error.message).slice(0, 2000)))
      else waiter.resolve(message.result)
    })
  }

  static async connect(cwd: string, onMessage: (message: RpcMessage) => void, onFailure: (error: Error) => void, launch?: { command: string; args: string[] }): Promise<CodexConnection> {
    const resolved = launch ?? await executable()
    const rpc = new CodexRpc(resolved.command, [...resolved.args, ...(launch ? [] : ['app-server', '--stdio'])], cwd, onMessage, onFailure)
    try {
      await rpc.request('initialize', { clientInfo: { name: 'kanban-web', title: 'Kanban Web', version: '1.0.1' }, capabilities: { experimentalApi: false } })
      rpc.send({ method: 'initialized', params: {} })
      return rpc
    } catch (error) { await rpc.close(); throw error }
  }

  private send(message: unknown) {
    if (this.closed || this.child.stdin.destroyed) throw new Error('Codex 连接不可用。')
    this.child.stdin.write(JSON.stringify(message) + '\n')
  }
  request(method: string, params: Record<string, unknown>): Promise<any> {
    return new Promise((resolve, reject) => {
      const id = ++this.nextId
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`Codex 请求超时：${method}；不会自动重试发送。`)) }, 12_000)
      this.pending.set(id, { resolve, reject, timer })
      try { this.send({ id, method, params }) } catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error) }
    })
  }
  respond(id: number | string, result: unknown) { this.send({ id, result }) }
  reject(id: number | string) { this.send({ id, error: { code: -32601, message: 'Kanban does not support or authorize this request.' } }) }
  async close() {
    if (!this.closed) {
      this.closed = true
      for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(new Error('Codex 连接已关闭。')) }
      this.pending.clear()
      this.child.stdin.end()
    }
    const timer = setTimeout(() => this.child.kill(), 1500)
    await this.stopped
    clearTimeout(timer)
  }
}
