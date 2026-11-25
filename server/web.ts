import { readFile, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { createServer as createViteServer, normalizePath } from 'vite'
import type { IncomingMessage, ServerResponse } from 'node:http'

function escapeGlob(value: string) {
  return normalizePath(value).replace(/([*?\[\]{}()!+@])/g, '\\$1')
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
  const dataPattern = escapeGlob(directory)
  const privateFiles = new Set<string>([resolve(root, 'one_time_key.json')])
  const denyFiles = ['**/one_time_key.json', '**/one_time_key.json.*.tmp']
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
      if (normalizedPrivateFiles.includes(normalizePath(candidate).toLowerCase())) {
        response.writeHead(403); response.end('Private data'); return
      }
      const actual = await realpath(candidate).catch(() => undefined)
      if (actual) {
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
