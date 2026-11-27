import { randomUUID } from 'node:crypto'
import { open, rename, unlink } from 'node:fs/promises'
import { isAbsolute, normalize, relative, resolve, sep } from 'node:path'

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const RENAME_RETRY_DELAYS_MS = [15, 35, 70]

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms))
}

async function renameWithWindowsRetry(source: string, target: string): Promise<void> {
  let attempt = 0
  while (true) {
    try {
      await rename(source, target)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (process.platform === 'win32' && code && RETRYABLE_RENAME_CODES.has(code) && attempt < RENAME_RETRY_DELAYS_MS.length) {
        await sleep(RENAME_RETRY_DELAYS_MS[attempt++])
        continue
      }
      throw error
    }
  }
}

export interface AtomicWriteOptions {
  mode?: number
}

/**
 * 原子写入文本文件：以独占方式写入同目录临时文件、fsync 落盘后原子重命名替换目标文件，
 * 失败时自动清理临时文件，避免半截写入损坏原数据。
 */
export async function writeTextAtomic(filePath: string, content: string, options: AtomicWriteOptions = {}): Promise<void> {
  const mode = options.mode ?? 0o600
  const temporary = `${filePath}.${randomUUID()}.tmp`
  let failed = false
  try {
    const file = await open(temporary, 'wx', mode)
    try {
      await file.writeFile(content, 'utf8')
      await file.sync()
    } finally {
      await file.close()
    }
    await renameWithWindowsRetry(temporary, filePath)
  } catch (error) {
    failed = true
    throw error
  } finally {
    await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
      if (!failed && error.code !== 'ENOENT') throw error
    })
  }
}

export interface AtomicJsonOptions extends AtomicWriteOptions {
  pretty?: boolean
  trailingNewline?: boolean
}

export async function writeJsonAtomic(filePath: string, value: unknown, options: AtomicJsonOptions = {}): Promise<void> {
  const { pretty = true, trailingNewline = false, mode = 0o600 } = options
  const serialized = JSON.stringify(value, null, pretty ? 2 : undefined) + (trailingNewline ? '\n' : '')
  await writeTextAtomic(filePath, serialized, { mode })
}

export function samePath(a: string, b: string): boolean {
  return process.platform === 'win32'
    ? normalize(a).toLowerCase() === normalize(b).toLowerCase()
    : normalize(a) === normalize(b)
}

export function isPathInside(parentDir: string, targetPath: string): boolean {
  const rel = relative(resolve(parentDir), resolve(targetPath))
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}
