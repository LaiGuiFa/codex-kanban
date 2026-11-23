import { readFile, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { createServer as createViteServer, normalizePath } from 'vite'
import type { IncomingMessage, ServerResponse } from 'node:http'

export async function createWebUi(root: string, directory: string, port: number) {
  const privateDirectory = await realpath(directory)
  const dataPattern = normalizePath(directory).replace(/([*?\[\]{}()!+@])/g, '\\$1')
  // public 静态中间件会跳过 fs.deny，仅显式提供现有图标，其余交给受限 Vite。
  const vite = await createViteServer({ root, publicDir: false, server: { middlewareMode: true, hmr: port ? { port: port + 1, host: '127.0.0.1' } : false, fs: { allow: [root], deny: [`${dataPattern}/**`, '**/.kanban/**', '**/.preview/**', '**/.npm-cache/**', '**/.git/**', '**/.env*', '**/*.{crt,pem}'] } }, appType: 'spa' })
  const middleware = (request: IncomingMessage, response: ServerResponse) => {
    if (new URL(request.url ?? '/', 'http://localhost').pathname === '/favicon.svg') {
      void readFile(join(root, 'public/favicon.svg')).then((content) => {
        response.writeHead(200, { 'Content-Type': 'image/svg+xml', 'X-Content-Type-Options': 'nosniff' }); response.end(content)
      }).catch(() => { response.writeHead(404); response.end() })
      return
    }
    void (async () => {
      const path = decodeURIComponent(new URL(request.url ?? '/', 'http://localhost').pathname)
      const candidate = path.startsWith('/@fs/') ? path.slice(5).replace(/^\/(?=[a-z]:)/i, '') : resolve(root, `.${path}`)
      const actual = await realpath(candidate).catch(() => undefined)
      if (actual) {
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
