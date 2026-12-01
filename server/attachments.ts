import { randomUUID } from 'node:crypto'
import { mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { ATTACHMENT_EXTENSIONS, MAX_ATTACHMENT_BYTES, type Attachment, type BoardData } from '../src/data.ts'
import { BoardError } from './store.ts'

export const DEFAULT_ORPHAN_GRACE_MS = 24 * 3_600_000
export const TEXT_ATTACHMENT_EXTENSIONS = ['.txt', '.md', '.log', '.csv', '.json'] as const

export interface OrphanAttachmentsReport {
  totalOrphans: number
  eligibleCount: number
  eligibleBytes: number
  protectedCount: number
  graceHours: number
}

export interface OrphanSweepResult {
  removedCount: number
  freedBytes: number
  remainingOrphans: number
}

const mimeTypes: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.pdf': 'application/pdf' }
const isId = (id: string) => /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id)

export class AttachmentStore {
  private directory: string
  private sweepQueue: Promise<unknown> = Promise.resolve()
  private constructor(directory: string) { this.directory = join(directory, 'uploads') }
  static async open(directory: string) {
    const store = new AttachmentStore(directory)
    await mkdir(store.directory, { recursive: true })
    return store
  }
  async save(chunks: AsyncIterable<Uint8Array>, originalName: string, contentLength?: number): Promise<Attachment> {
    const name = originalName.split(/[\\/]/).at(-1)!.replace(/[\x00-\x1f\x7f]/g, '').trim()
    const extension = extname(name).toLowerCase()
    if (!name || name.length > 200 || !ATTACHMENT_EXTENSIONS.includes(extension)) throw new BoardError(400, 'file_type', '文件类型不支持或名称过长。')
    if (contentLength !== undefined && contentLength > MAX_ATTACHMENT_BYTES) throw new BoardError(413, 'file_size', '每个附件最多 20 MiB。')
    const id = randomUUID()
    const temporary = join(this.directory, `${id}.part`)
    const target = join(this.directory, `${id}.bin`)
    let size = 0
    let prefix = Buffer.alloc(0)
    let success = false
    try {
      const file = await open(temporary, 'wx', 0o600)
      try {
        for await (const chunk of chunks) {
          size += chunk.length
          if (size > MAX_ATTACHMENT_BYTES) throw new BoardError(413, 'file_size', '每个附件最多 20 MiB。')
          if (prefix.length < 32) prefix = Buffer.concat([prefix, chunk]).subarray(0, 32)
          await file.writeFile(chunk)
        }
        if (contentLength !== undefined && contentLength !== size) throw new BoardError(400, 'incomplete_upload', '上传未完整接收。')
        const signature = prefix.toString('hex')
        const zip = signature.startsWith('504b0304') || signature.startsWith('504b0506')
        const ole = signature.startsWith('d0cf11e0a1b11ae1')
        const valid = extension === '.png' ? signature.startsWith('89504e470d0a1a0a')
          : ['.jpg', '.jpeg'].includes(extension) ? signature.startsWith('ffd8ff')
          : extension === '.gif' ? /^GIF8[79]a/.test(prefix.toString('ascii'))
          : extension === '.webp' ? prefix.toString('ascii', 0, 4) === 'RIFF' && prefix.toString('ascii', 8, 12) === 'WEBP'
          : extension === '.pdf' ? prefix.toString('ascii', 0, 5) === '%PDF-'
          : ['.zip', '.docx', '.xlsx', '.pptx'].includes(extension) ? zip
          : ['.doc', '.xls', '.ppt'].includes(extension) ? ole
          : true
        if (!valid) throw new BoardError(400, 'file_signature', '文件内容与扩展名不一致。')
        await file.sync()
      } finally { await file.close() }
      const metadata: Attachment = { id, name, size, mimeType: mimeTypes[extension] ?? 'application/octet-stream', createdAt: Date.now() }
      await rename(temporary, target)
      await writeFile(join(this.directory, `${id}.json`), JSON.stringify(metadata), { flag: 'wx', mode: 0o600 })
      success = true
      return metadata
    } finally {
      if (!success) for (const path of [temporary, target, join(this.directory, `${id}.json`)]) await unlink(path).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error })
    }
  }
  async metadata(id: string): Promise<Attachment> {
    if (!isId(id)) throw new BoardError(404, 'attachment', '附件不存在。')
    try {
      const value = JSON.parse(await readFile(join(this.directory, `${id}.json`), 'utf8')) as Attachment
      const file = await stat(join(this.directory, `${id}.bin`))
      if (value.id !== id || typeof value.name !== 'string' || value.name.length > 200 || value.size !== file.size || file.size > MAX_ATTACHMENT_BYTES || !['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf', 'application/octet-stream'].includes(value.mimeType)) throw new Error('invalid metadata')
      return value
    } catch { throw new BoardError(404, 'attachment', '附件文件不存在或元信息无效。') }
  }
  async verify(board: BoardData, previousBoard?: BoardData) {
    const trusted = new Map<string, Attachment>()
    if (previousBoard) {
      for (const task of [...previousBoard.tasks, ...(previousBoard.trashedTasks ?? [])]) {
        for (const attachment of task.attachments ?? []) {
          trusted.set(attachment.id, attachment)
        }
      }
    }
    for (const task of [...board.tasks, ...(board.trashedTasks ?? [])]) {
      for (const attachment of task.attachments ?? []) {
        if (Object.keys(attachment).length !== 5) {
          throw new BoardError(400, 'attachment_metadata', '附件元信息不可修改，请重新上传。')
        }
        const existing = trusted.get(attachment.id)
        if (existing && (['id', 'name', 'size', 'mimeType', 'createdAt'] as const).every((key) => existing[key] === attachment[key])) {
          continue
        }
        const metadata = await this.metadata(attachment.id)
        if ((['id', 'name', 'size', 'mimeType', 'createdAt'] as const).some((key) => metadata[key] !== attachment[key])) {
          throw new BoardError(400, 'attachment_metadata', '附件元信息不可修改，请重新上传。')
        }
      }
    }
  }
  async read(id: string, offset = 0, maximum = 64 * 1024) {
    const attachment = await this.metadata(id)
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > attachment.size || !Number.isSafeInteger(maximum) || maximum < 1 || maximum > 256 * 1024) throw new BoardError(400, 'attachment_range', '附件读取范围无效。')
    const file = await open(join(this.directory, `${id}.bin`), 'r')
    try {
      const buffer = Buffer.alloc(Math.min(maximum, attachment.size - offset))
      const { bytesRead } = await file.read(buffer, 0, buffer.length, offset)
      return { attachment, offset, nextOffset: offset + bytesRead < attachment.size ? offset + bytesRead : null, encoding: 'base64', data: buffer.subarray(0, bytesRead).toString('base64') }
    } finally { await file.close() }
  }
  async download(id: string, inline: boolean, request: IncomingMessage, response: ServerResponse) {
    const attachment = await this.metadata(id)
    const file = await open(join(this.directory, `${id}.bin`), 'r')
    const image = inline && attachment.mimeType.startsWith('image/')
    response.writeHead(200, { 'Content-Type': image ? attachment.mimeType : 'application/octet-stream', 'Content-Length': attachment.size, 'Content-Disposition': `${image ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(attachment.name)}`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox" })
    if (request.method === 'HEAD') { await file.close(); response.end(); return }
    const stream = file.createReadStream()
    response.once('close', () => stream.destroy())
    stream.once('error', () => response.destroy())
    stream.pipe(response)
  }

  async readTextExcerpt(id: string, maxBytes = 16 * 1024): Promise<{ text: string; truncated: boolean } | null> {
    const attachment = await this.metadata(id)
    const ext = extname(attachment.name).toLowerCase()
    if (!TEXT_ATTACHMENT_EXTENSIONS.includes(ext as (typeof TEXT_ATTACHMENT_EXTENSIONS)[number])) return null
    const file = await open(join(this.directory, `${id}.bin`), 'r')
    try {
      const length = Math.min(attachment.size, maxBytes)
      const buffer = Buffer.alloc(length)
      const { bytesRead } = await file.read(buffer, 0, length, 0)
      const slice = buffer.subarray(0, bytesRead)
      if (slice.includes(0)) return null
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(slice, { stream: attachment.size > maxBytes })
        return { text, truncated: attachment.size > maxBytes }
      } catch {
        return null
      }
    } finally {
      await file.close()
    }
  }

  async imagePath(id: string): Promise<string> {
    const attachment = await this.metadata(id)
    if (!attachment.mimeType.startsWith('image/')) throw new BoardError(400, 'attachment_image', '附件不是图片。')
    const path = join(this.directory, `${id}.bin`)
    const file = await open(path, 'r')
    await file.close()
    return path
  }

  private collectReferencedIds(board: BoardData): Set<string> {
    const referenced = new Set<string>()
    for (const task of [...board.tasks, ...(board.trashedTasks ?? [])]) {
      for (const attachment of task.attachments ?? []) referenced.add(attachment.id)
    }
    return referenced
  }

  private async scanOrphans(board: BoardData, graceMs = DEFAULT_ORPHAN_GRACE_MS, now = Date.now()) {
    const referenced = this.collectReferencedIds(board)
    const entries = await readdir(this.directory).catch(() => [] as string[])
    const ids = new Set<string>()
    for (const name of entries) {
      const match = /^([a-f0-9-]{36})\.(bin|json)$/i.exec(name)
      if (match && isId(match[1]) && !referenced.has(match[1])) ids.add(match[1])
    }
    const eligible: Array<{ id: string; bytes: number }> = []
    let protectedCount = 0
    for (const id of ids) {
      const binPath = join(this.directory, `${id}.bin`)
      const jsonPath = join(this.directory, `${id}.json`)
      const binInfo = await stat(binPath).catch(() => undefined)
      const jsonInfo = await stat(jsonPath).catch(() => undefined)
      if (!binInfo && !jsonInfo) continue
      let createdAt = 0
      let bytes = 0
      if (jsonInfo) {
        try {
          const meta = JSON.parse(await readFile(jsonPath, 'utf8')) as Partial<Attachment>
          if (typeof meta.createdAt === 'number' && Number.isFinite(meta.createdAt)) createdAt = meta.createdAt
        } catch { /* 回退到文件 mtime */ }
      }
      if (binInfo) {
        bytes += binInfo.size
        if (!createdAt) createdAt = binInfo.mtimeMs
      }
      if (jsonInfo) {
        bytes += jsonInfo.size
        if (!createdAt) createdAt = jsonInfo.mtimeMs
      }
      if (now - createdAt >= graceMs) eligible.push({ id, bytes })
      else protectedCount += 1
    }
    return { totalOrphans: eligible.length + protectedCount, eligible, protectedCount }
  }

  async inspectOrphans(board: BoardData, graceMs = DEFAULT_ORPHAN_GRACE_MS, now = Date.now()): Promise<OrphanAttachmentsReport> {
    const scanned = await this.scanOrphans(board, graceMs, now)
    return {
      totalOrphans: scanned.totalOrphans,
      eligibleCount: scanned.eligible.length,
      eligibleBytes: scanned.eligible.reduce((sum, item) => sum + item.bytes, 0),
      protectedCount: scanned.protectedCount,
      graceHours: Math.max(0, Math.round(graceMs / 3_600_000)),
    }
  }

  sweepOrphans(boardOrSnapshot: BoardData | (() => BoardData), graceMs = DEFAULT_ORPHAN_GRACE_MS, now = Date.now()): Promise<OrphanSweepResult> {
    const getBoard = typeof boardOrSnapshot === 'function' ? boardOrSnapshot : () => boardOrSnapshot
    const job = this.sweepQueue.then(async () => {
      const scanned = await this.scanOrphans(getBoard(), graceMs, now)
      let removedCount = 0
      let freedBytes = 0
      for (const item of scanned.eligible) {
        // 删除前再次核对最新台账快照，避免扫描期间刚被任务关联的附件被误删（TOCTOU）。
        if (this.collectReferencedIds(getBoard()).has(item.id)) continue
        let deletedAny = false
        for (const ext of ['.bin', '.json']) {
          try {
            await unlink(join(this.directory, `${item.id}${ext}`))
            deletedAny = true
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          }
        }
        if (deletedAny) {
          removedCount += 1
          freedBytes += item.bytes
        }
      }
      return {
        removedCount,
        freedBytes,
        remainingOrphans: scanned.protectedCount,
      }
    })
    this.sweepQueue = job.catch(() => undefined)
    return job
  }
}
