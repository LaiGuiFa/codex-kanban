import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { BoardError } from './store.ts'

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
export const MAX_PAIRING_ATTEMPTS = 5

export type OneTimeKeyStatus = 'available' | 'used' | 'invalidated'

export interface OneTimeKeyRecord {
  key: string
  createdAt: string
  used: boolean
  usedAt?: string
  invalidated?: boolean
  invalidatedAt?: string
}

export function formatLocalIso(date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  const offsetMinutes = -date.getTimezoneOffset()
  const sign = offsetMinutes >= 0 ? '+' : '-'
  const abs = Math.abs(offsetMinutes)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
}

export function generateOneTimeKey(): string {
  const bytes = randomBytes(12)
  let raw = ''
  for (const byte of bytes) raw += ALPHABET[byte & 31]
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`
}

export function normalizeOneTimeKey(value: string): string {
  return value.replace(/[\s-]+/g, '').toUpperCase()
}

export class OneTimeKeyStore {
  readonly key: string
  readonly createdAt: string
  readonly filePath?: string
  private readonly normalizedKey: string
  private used = false
  private usedAt?: string
  private invalidated = false
  private invalidatedAt?: string
  private failedAttempts = 0
  private queue: Promise<unknown> = Promise.resolve()

  constructor(key = generateOneTimeKey(), filePath?: string, createdAt = formatLocalIso()) {
    this.key = key
    this.normalizedKey = normalizeOneTimeKey(key)
    this.createdAt = createdAt
    this.filePath = filePath
  }

  static async create(filePath?: string, key = generateOneTimeKey()): Promise<OneTimeKeyStore> {
    const store = new OneTimeKeyStore(key, filePath)
    if (filePath) await store.persist()
    return store
  }

  status(): OneTimeKeyStatus {
    if (this.used) return 'used'
    if (this.invalidated) return 'invalidated'
    return 'available'
  }

  record(): OneTimeKeyRecord {
    return {
      key: this.key,
      createdAt: this.createdAt,
      used: this.used,
      ...(this.usedAt ? { usedAt: this.usedAt } : {}),
      ...(this.invalidated ? { invalidated: true, invalidatedAt: this.invalidatedAt } : {}),
    }
  }

  private async persist(): Promise<void> {
    if (!this.filePath) return
    await mkdir(dirname(this.filePath), { recursive: true })
    const temporary = `${this.filePath}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, JSON.stringify(this.record(), null, 2) + '\n', { flag: 'wx', mode: 0o600 })
      await rename(temporary, this.filePath)
    } finally {
      await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
      })
    }
  }

  redeem<T>(candidate: string, issue: () => Promise<T>): Promise<T> {
    const result = this.queue.then(async () => {
      if (this.used) throw new BoardError(401, 'pairing_used', '本次启动的一次性配对码已使用，请重启服务生成新的配对码。')
      if (this.invalidated) throw new BoardError(401, 'pairing_invalidated', '配对码错误次数过多已作废，请重启服务生成新的配对码。')
      const normalized = normalizeOneTimeKey(candidate)
      const expected = Buffer.from(this.normalizedKey)
      const actual = Buffer.from(normalized)
      const matched = actual.length > 0 && actual.length === expected.length && timingSafeEqual(actual, expected)
      if (!matched) {
        this.failedAttempts += 1
        if (this.failedAttempts >= MAX_PAIRING_ATTEMPTS) {
          this.invalidated = true
          this.invalidatedAt = formatLocalIso()
          await this.persist().catch(() => undefined)
          throw new BoardError(401, 'pairing_invalidated', '配对码错误次数过多已作废，请重启服务生成新的配对码。')
        }
        throw new BoardError(401, 'pairing_invalid', `配对码不正确，还剩 ${MAX_PAIRING_ATTEMPTS - this.failedAttempts} 次机会。`)
      }
      const issued = await issue()
      this.used = true
      this.usedAt = formatLocalIso()
      await this.persist().catch(() => undefined)
      return issued
    })
    this.queue = result.catch(() => undefined)
    return result
  }
}
