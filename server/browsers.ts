import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { BoardError } from './store.ts'
import { writeJsonAtomic } from './fs-atomic.ts'

interface BrowserCredential { id: string; label: string; hash: string; createdAt: number }
const TOKEN_HEX_RE = /^[a-f0-9]{64}$/
const digest = (token: string) => createHash('sha256').update(token).digest('hex')

export class BrowserRegistry {
  private entries: BrowserCredential[] = []
  private queue: Promise<unknown> = Promise.resolve()
  private file?: string
  constructor(file?: string) { this.file = file }

  static async open(directory: string) {
    const registry = new BrowserRegistry(join(directory, 'browsers.json'))
    try {
      registry.entries = z.array(z.object({ id: z.uuid(), label: z.string().min(1).max(80), hash: z.string().regex(/^[a-f0-9]{64}$/), createdAt: z.number().finite() }).strict()).max(100).parse(JSON.parse(await readFile(registry.file!, 'utf8')))
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('浏览器认证文件损坏，已停止启动。', { cause: error }) }
    return registry
  }

  list() { return this.entries.map(({ hash: _hash, ...entry }) => ({ ...entry })) }
  has(id: string) { return this.entries.some((entry) => entry.id === id) }
  authenticate(token: string) {
    if (!TOKEN_HEX_RE.test(token)) throw new BoardError(401, 'browser_auth', '当前浏览器尚未配对或认证已撤销，请输入一次性配对码重新配对。')
    const candidate = createHash('sha256').update(token).digest()
    let matched: BrowserCredential | undefined
    for (const item of this.entries) {
      const stored = Buffer.from(item.hash, 'hex')
      if (stored.length === candidate.length && timingSafeEqual(stored, candidate)) {
        matched = item
      }
    }
    if (!matched) throw new BoardError(401, 'browser_auth', '当前浏览器尚未配对或认证已撤销，请输入一次性配对码重新配对。')
    return matched.id
  }

  private save(change: (entries: BrowserCredential[]) => void) {
    const result = this.queue.then(async () => {
      const next = structuredClone(this.entries)
      change(next)
      if (this.file) await writeJsonAtomic(this.file, next)
      this.entries = next
    })
    this.queue = result.catch(() => undefined)
    return result
  }

  async issue(userAgent: string) {
    const label = /Edg\//.test(userAgent) ? 'Edge' : /Firefox\//.test(userAgent) ? 'Firefox' : /Chrome\//.test(userAgent) ? 'Chrome' : /Safari\//.test(userAgent) ? 'Safari' : '浏览器'
    const token = randomBytes(32).toString('hex')
    const entry = { id: randomUUID(), label, hash: digest(token), createdAt: Date.now() }
    await this.save((entries) => {
      if (entries.length >= 100) throw new BoardError(400, 'browser_limit', '最多记住 100 个浏览器，请先撤销不用的浏览器。')
      entries.push(entry)
    })
    return { id: entry.id, token }
  }

  async revoke(id: string) { await this.save((entries) => { const index = entries.findIndex((entry) => entry.id === id); if (index >= 0) entries.splice(index, 1) }) }
}
