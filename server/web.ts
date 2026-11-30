import { readFile, realpath, stat } from 'node:fs/promises'
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { createServer as createViteServer, normalizePath } from 'vite'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isPathInside } from './fs-atomic.ts'

const STATIC_MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
}

function escapeGlob(value: string) {
  return normalizePath(value).replace(/([*?[\]{}()!+@])/g, '\\$1')
}

function candidatePath(root: string, pathname: string): string {
  if (pathname.startsWith('/@fs/')) return pathname.slice(5).replace(/^\/(?=[a-z]:)/i, '')
  if (pathname.startsWith('/@id/')) {
    const target = pathname.slice(5).replace(/^\/+(?=[a-z]:)/i, '')
    if (/^[a-z]:/i.test(target)) return target
    const normalized = target.replace(/^\/+/, '')
    return resolve(root, normalized)
  }
  return resolve(root, `.${pathname}`)
}

export async function createWebUi(root: string, directory: string, port: number, extraPrivateFiles: string[] = []) {
  const privateDirectory = await realpath(directory)
  const reviewLogDirectory = await realpath(resolve(root, 'review_log')).catch(() => resolve(root, 'review_log'))
  const dataPattern = escapeGlob(directory)
  const privateFiles = new Set<string>([resolve(root, 'one_time_key.json')])
  const denyFiles = ['**/one_time_key.json', '**/one_time_key.json.*.tmp', '**/review_log/**']
  for (const file of extraPrivateFiles) {
    const resolved = resolve(file)
    privateFiles.add(resolved)
    denyFiles.push(escapeGlob(resolved))
    const actual = await realpath(resolved).catch(() => undefined)
    if (actual) {
      privateFiles.add(actual)
      denyFiles.push(escapeGlob(actual))
    }
  }
  const normalizedPrivateFiles = [...privateFiles].map((file) => normalizePath(file).toLowerCase())
  // public 静态中间件会跳过 fs.deny，仅显式提供现有图标，其余交给受限 Vite。
  const vite = await createViteServer({ root, publicDir: false, server: { middlewareMode: true, hmr: port ? { port: port + 1, host: '127.0.0.1' } : false, fs: { allow: [root], deny: [`${dataPattern}/**`, '**/.kanban/**', '**/.preview/**', '**/.npm-cache/**', '**/.git/**', '**/.env*', '**/*.{crt,pem}', ...denyFiles] } }, appType: 'spa' })
  const middleware = (request: IncomingMessage, response: ServerResponse) => {
    const parsedUrl = new URL(request.url ?? '/', 'http://localhost')
    if (parsedUrl.pathname === '/favicon.svg') {
      void readFile(join(root, 'public/favicon.svg')).then((content) => {
        response.writeHead(200, { 'Content-Type': 'image/svg+xml', 'X-Content-Type-Options': 'nosniff' }); response.end(content)
      }).catch(() => { response.writeHead(404); response.end() })
      return
    }
    void (async () => {
      const path = decodeURIComponent(parsedUrl.pathname)
      if (path.toLowerCase().includes('one_time_key.json')) {
        response.writeHead(403); response.end('Private data'); return
      }
      const candidate = candidatePath(root, path)
      if (candidate.toLowerCase() === reviewLogDirectory.toLowerCase() || isPathInside(reviewLogDirectory, candidate)) {
        response.writeHead(403); response.end('Private data'); return
      }
      if (normalizedPrivateFiles.includes(normalizePath(candidate).toLowerCase())) {
        response.writeHead(403); response.end('Private data'); return
      }
      const actual = await realpath(candidate).catch(() => undefined)
      if (actual) {
        if (actual.toLowerCase() === reviewLogDirectory.toLowerCase() || isPathInside(reviewLogDirectory, actual)) {
          response.writeHead(403); response.end('Private data'); return
        }
        if (normalizedPrivateFiles.includes(normalizePath(actual).toLowerCase())) {
          response.writeHead(403); response.end('Private data'); return
        }
        const part = relative(privateDirectory, actual)
        if (part === '' || (!isAbsolute(part) && part !== '..' && !part.startsWith(`..${sep}`))) {
          response.writeHead(403); response.end('Private data'); return
        }
      }
      vite.middlewares(request, response)
    })().catch(() => { if (!response.headersSent) response.writeHead(400); response.end() })
  }
  return { middleware, close: () => vite.close() }
}

/**
 * 生产静态托管模式：直接服务 `dist/` 构建产物，不启动 Vite Dev Server 与 HMR 端口。
 */
export async function createStaticWebUi(root: string, distDirectory: string, directory: string, extraPrivateFiles: string[] = []) {
  const indexFile = join(distDirectory, 'index.html')
  let canonicalDist: string
  try {
    if (!(await stat(indexFile)).isFile()) throw new Error('missing index')
    canonicalDist = await realpath(distDirectory)
  } catch {
    throw new Error('生产静态产物不存在（缺少 dist/index.html），请先运行 npm run build。')
  }
  const canonicalPrivate = await realpath(directory)
  const reviewLogDirectory = await realpath(resolve(root, 'review_log')).catch(() => resolve(root, 'review_log'))
  const privateFiles = new Set<string>([resolve(root, 'one_time_key.json')])
  for (const file of extraPrivateFiles) {
    const resolved = resolve(file)
    privateFiles.add(resolved)
    const actual = await realpath(resolved).catch(() => undefined)
    if (actual) privateFiles.add(actual)
  }
  const normalizedPrivateFiles = [...privateFiles].map((file) => normalizePath(file).toLowerCase())
  const isBlocked = (actualPath: string) => {
    if (actualPath.toLowerCase() === reviewLogDirectory.toLowerCase() || isPathInside(reviewLogDirectory, actualPath)) return true
    if (normalizedPrivateFiles.includes(normalizePath(actualPath).toLowerCase())) return true
    if (normalizePath(actualPath).toLowerCase() === normalizePath(canonicalPrivate).toLowerCase()) return true
    return isPathInside(canonicalPrivate, actualPath)
  }

  const canonicalPublic = await realpath(join(root, 'public')).catch(() => undefined)

  const sendFile = async (filePath: string, request: IncomingMessage, response: ServerResponse, cacheControl: string) => {
    const content = await readFile(filePath)
    const contentType = STATIC_MIME_TYPES[extname(filePath).toLowerCase()] ?? 'application/octet-stream'
    response.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': content.byteLength,
      'Cache-Control': cacheControl,
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
    })
    response.end(request.method === 'HEAD' ? undefined : content)
  }

  const middleware = (request: IncomingMessage, response: ServerResponse) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { Allow: 'GET, HEAD', 'X-Content-Type-Options': 'nosniff' })
      response.end()
      return
    }
    void (async () => {
      const parsedUrl = new URL(request.url ?? '/', 'http://localhost')
      let decoded: string
      try { decoded = decodeURIComponent(parsedUrl.pathname) }
      catch { response.writeHead(400); response.end('Bad Request'); return }

      const lower = decoded.toLowerCase()
      const segments = decoded.split('/')
      if (
        decoded.includes('\0') ||
        decoded.includes('\\') ||
        lower.includes('one_time_key.json') ||
        decoded.startsWith('/@fs/') ||
        decoded.startsWith('/@id/') ||
        segments.some((part) => part.startsWith('.'))
      ) {
        response.writeHead(403); response.end('Private data'); return
      }

      if (decoded === '/favicon.svg') {
        const candidates = [
          { base: canonicalDist, file: join(canonicalDist, 'favicon.svg') },
          ...(canonicalPublic ? [{ base: canonicalPublic, file: join(canonicalPublic, 'favicon.svg') }] : []),
        ]
        for (const entry of candidates) {
          const actual = await realpath(entry.file).catch(() => undefined)
          if (!actual || isBlocked(actual) || !isPathInside(entry.base, actual)) continue
          const info = await stat(actual).catch(() => undefined)
          if (info?.isFile()) {
            await sendFile(actual, request, response, 'public, max-age=3600')
            return
          }
        }
        response.writeHead(404); response.end(); return
      }

      const relPath = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '')
      const candidate = resolve(canonicalDist, relPath)
      if (!isPathInside(canonicalDist, candidate)) {
        response.writeHead(403); response.end('Private data'); return
      }

      const actual = await realpath(candidate).catch(() => undefined)
      if (actual) {
        if (isBlocked(actual) || !isPathInside(canonicalDist, actual)) {
          response.writeHead(403); response.end('Private data'); return
        }
        const info = await stat(actual).catch(() => undefined)
        if (info?.isFile()) {
          const isHashedAsset = decoded.startsWith('/assets/')
          await sendFile(actual, request, response, isHashedAsset ? 'public, max-age=31536000, immutable' : 'no-cache')
          return
        }
      }

      // 仅对无扩展名的 SPA 前端路由回退 index.html；静态资源/JSON 等缺失路径明确返回 404。
      if (extname(relPath)) {
        response.writeHead(404, { 'X-Content-Type-Options': 'nosniff' })
        response.end('Not Found')
        return
      }
      await sendFile(join(canonicalDist, 'index.html'), request, response, 'no-cache')
    })().catch(() => { if (!response.headersSent) response.writeHead(500); response.end() })
  }

  return { middleware, close: async () => {} }
}
