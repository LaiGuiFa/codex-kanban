import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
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

export function sanitizeDiagnosticExcerpt(raw: string): string {
  if (!raw) return ''
  const stripped = raw
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)[^/\s@]+@/gi, '$1[REDACTED]@')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{6,}\b/g, '[REDACTED_KEY]')
    .replace(/\b(?:sk|rk|pk|xox[baprs])-[A-Za-z0-9_-]{6,}\b/g, '[REDACTED_KEY]')
    .replace(/\b([A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL)[A-Za-z0-9_]*)((?:\\?["'])?\s*[=:]\s*)(?:\\?"[^"\\]*(?:\\.[^"\\]*)*"|\\?'[^'\\]*(?:\\.[^'\\]*)*'|[^\s"'`,;}\]]+)/gi, '$1$2[REDACTED]')
    .replace(/([?&](?:key|token|secret|password|sig|signature|access_token|api_key)=)[^&\s"']+/gi, '$1[REDACTED]')
  const lines = stripped.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  if (!lines.length) return ''
  return lines.slice(-2).join(' | ').slice(0, 280)
}

function killProcessTree(child: ChildProcessWithoutNullStreams): void {
  if (child.exitCode !== null) return
  const pid = child.pid
  if (process.platform === 'win32' && pid && Number.isSafeInteger(pid) && pid > 0) {
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, shell: false, timeout: 3000 }, (error) => {
      if (error && child.exitCode === null) {
        try { child.kill() } catch { /* 进程可能已退出 */ }
      }
    })
    return
  }
  if (process.platform !== 'win32' && pid && Number.isSafeInteger(pid) && pid > 0) {
    try { process.kill(-pid, 'SIGKILL'); return } catch { /* 回退单进程信号 */ }
  }
  try { child.kill('SIGKILL') } catch { /* 进程可能已退出 */ }
}

export interface RpcLaunchOptions {
  command: string
  args: string[]
  graceMs?: number
  hardTimeoutMs?: number
}

export class CodexRpc implements CodexConnection {
  private child: ChildProcessWithoutNullStreams
  private pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  private nextId = 0
  private closed = false
  private stopped: Promise<void>
  private resolveStopped!: () => void
  private stderrTail = ''
  private graceMs: number
  private hardTimeoutMs: number

  private constructor(
    command: string,
    args: string[],
    cwd: string,
    onMessage: (message: RpcMessage) => void,
    onFailure: (error: Error) => void,
    graceMs = 1500,
    hardTimeoutMs = 1500,
  ) {
    this.graceMs = graceMs
    this.hardTimeoutMs = hardTimeoutMs
    this.child = spawn(command, args, {
      cwd,
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.stopped = new Promise((resolve) => {
      this.resolveStopped = resolve
      this.child.once('close', () => resolve())
    })
    const lines = createInterface({ input: this.child.stdout })
    const fail = (error: Error) => {
      for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(error) }
      this.pending.clear()
      if (!this.closed) { this.closed = true; onFailure(error); killProcessTree(this.child) }
    }
    this.child.once('error', () => fail(new Error('无法启动 Codex App Server，请检查本机安装。')))
    this.child.once('exit', (code, signal) => {
      lines.close()
      const diag = sanitizeDiagnosticExcerpt(this.stderrTail)
      const codeInfo = code !== null && code !== 0 ? `（退出码 ${code}）` : signal ? `（信号 ${signal}）` : ''
      const diagInfo = diag ? ` 诊断：${diag}` : ''
      fail(new Error(`Codex App Server 连接已断开${codeInfo}；不会自动重发任务。${diagInfo}`.trim()))
    })
    this.child.stdin.on('error', () => fail(new Error('Codex App Server 输入通道已断开。')))
    this.child.stderr.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      this.stderrTail = (this.stderrTail + text).slice(-4096)
    })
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

  static async connect(cwd: string, onMessage: (message: RpcMessage) => void, onFailure: (error: Error) => void, launch?: RpcLaunchOptions): Promise<CodexConnection> {
    const resolved = launch ?? await executable()
    const rpc = new CodexRpc(
      resolved.command,
      [...resolved.args, ...(launch ? [] : ['app-server', '--stdio'])],
      cwd,
      onMessage,
      onFailure,
      launch?.graceMs,
      launch?.hardTimeoutMs,
    )
    try {
      await rpc.request('initialize', { clientInfo: { name: 'kanban-web', title: 'Kanban Web', version: '1.1.0' }, capabilities: { experimentalApi: false } })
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
    let forceTimer: ReturnType<typeof setTimeout> | undefined
    let hardTimer: ReturnType<typeof setTimeout> | undefined
    const gracefulOrForced = new Promise<void>((resolve) => {
      forceTimer = setTimeout(() => {
        killProcessTree(this.child)
        hardTimer = setTimeout(() => {
          this.child.stdin.destroy()
          this.child.stdout.destroy()
          this.child.stderr.destroy()
          this.child.unref()
          this.resolveStopped()
          resolve()
        }, this.hardTimeoutMs)
        hardTimer.unref?.()
      }, this.graceMs)
      forceTimer.unref?.()
    })
    await Promise.race([this.stopped, gracefulOrForced])
    if (forceTimer) clearTimeout(forceTimer)
    if (hardTimer) clearTimeout(hardTimer)
  }
}
