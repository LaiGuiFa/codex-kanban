import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer as createViteServer } from 'vite'
import { BoardStore } from './store.ts'
import { createBoardServer } from './http.ts'

const root = fileURLToPath(new URL('../', import.meta.url))
const port = Number(process.env.KANBAN_PORT ?? 5173)
if (!Number.isInteger(port) || port < 1 || port > 65534) throw new Error('KANBAN_PORT 无效（范围 1–65534）。')
const store = await BoardStore.open(resolve(process.env.KANBAN_DATA_DIR ?? resolve(root, '.kanban')))
const vite = await createViteServer({ root, server: { middlewareMode: true, hmr: { port: port + 1, host: '127.0.0.1' } }, appType: 'spa' })
const server = createBoardServer(store, vite.middlewares)
let stopping = false
async function stop() {
  if (stopping) return
  stopping = true
  server.closeAllConnections()
  await new Promise<void>((done) => server.close(() => done()))
  await vite.close()
  await store.close()
}
server.on('error', async (error) => { console.error(error.message); await stop(); process.exitCode = 1 })
process.once('SIGINT', async () => { await stop() })
process.once('SIGTERM', async () => { await stop() })
server.listen(port, '127.0.0.1', () => console.log(`Kanban: http://127.0.0.1:${port}/`))
