import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createWebUi } from './web.ts'
import { BoardStore } from './store.ts'
import { createBoardServer } from './http.ts'
import { AgentRegistry } from './agents.ts'
import { randomBytes } from 'node:crypto'
import { AttachmentStore } from './attachments.ts'
import { CodexService } from './codex.ts'
import { BrowserRegistry } from './browsers.ts'

const root = fileURLToPath(new URL('../', import.meta.url))
const port = Number(process.env.KANBAN_PORT ?? 5173)
if (!Number.isInteger(port) || port < 1 || port > 65534) throw new Error('KANBAN_PORT 无效（范围 1–65534）。')
const directory = resolve(process.env.KANBAN_DATA_DIR ?? resolve(root, '.kanban'))
const store = await BoardStore.open(directory)
const agents = await AgentRegistry.open(directory)
const attachments = await AttachmentStore.open(directory)
const codex = await CodexService.open(directory, store)
const browsers = await BrowserRegistry.open(directory)
const uiKey = randomBytes(32).toString('hex')
const web = await createWebUi(root, directory, port)
const printPairing = (url: string) => console.log(`Kanban: ${url}`)
const server = createBoardServer(store, web.middleware, { uiKey, agents, attachments, codex, browsers, onPairingRequested: printPairing })
let stopping = false
async function stop() {
  if (stopping) return
  stopping = true
  server.closeAllConnections()
  await new Promise<void>((done) => server.close(() => done()))
  await web.close()
  await codex.close()
  await store.close()
}
server.on('error', async (error) => { console.error(error.message); await stop(); process.exitCode = 1 })
process.once('SIGINT', async () => { await stop() })
process.once('SIGTERM', async () => { await stop() })
server.listen(port, '127.0.0.1', () => printPairing(`http://127.0.0.1:${port}/#pair=${uiKey}`))
