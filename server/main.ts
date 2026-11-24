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
import { confirmBrowserPairing } from './browser-pairing.ts'
import { fork } from 'node:child_process'

const restartExitCode = 75
if (!process.argv.includes('--kanban-service')) {
  let stopping = false
  let child: ReturnType<typeof fork>
  const launch = () => {
    child = fork(fileURLToPath(import.meta.url), [...process.argv.slice(2), '--kanban-service'], { stdio: ['inherit', 'inherit', 'inherit', 'ipc'] })
    child.once('error', (error) => { console.error(error.message); process.exitCode = 1 })
    child.once('exit', (code) => {
      if (!stopping && code === restartExitCode) launch()
      else { process.exitCode = stopping ? 0 : code ?? 1; if (process.connected) process.disconnect() }
    })
  }
  const shutdown = () => {
    stopping = true
    if (child.connected) child.send('shutdown', (error) => { if (error) console.error(error.message) })
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  process.once('message', (message) => { if (message === 'shutdown') shutdown() })
  process.once('disconnect', shutdown)
  launch()
} else await start()

async function start() {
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
  const server = createBoardServer(store, web.middleware, { uiKey, agents, attachments, codex, browsers, onPairingRequested: printPairing, confirmBrowserPairing, onRestart: () => { void stop(restartExitCode) } })
  let stopping: Promise<void> | undefined
  function stop(code = 0) {
    return stopping ??= (async () => {
      server.closeAllConnections()
      await new Promise<void>((done) => server.close(() => done()))
      await web.close()
      await codex.close()
      await store.close()
      process.exitCode = code
    })().catch((error) => { console.error(error); process.exitCode = 1 }).finally(() => { if (process.connected) process.disconnect() })
  }
  server.on('error', async (error) => { console.error(error.message); await stop(1) })
  process.once('SIGINT', async () => { await stop() })
  process.once('SIGTERM', async () => { await stop() })
  process.once('message', (message) => { if (message === 'shutdown') void stop() })
  process.once('disconnect', () => { void stop() })
  server.listen(port, '127.0.0.1', () => printPairing(`http://127.0.0.1:${port}/#pair=${uiKey}`))
}
