import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { ATTACHMENT_EXTENSIONS, MAX_ATTACHMENT_BYTES, type Attachment, type BoardData } from '../src/data.ts'
import { BoardError } from './store.ts'

const mimeTypes: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.pdf': 'application/pdf' }
const isId = (id: string) => /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id)

export class AttachmentStore {
  private directory: string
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
}
