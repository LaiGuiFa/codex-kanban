import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createStaticWebUi, createWebUi } from './web.ts'
import { BoardStore } from './store.ts'
import { createBoardServer } from './http.ts'
import { AgentRegistry } from './agents.ts'
import { AttachmentStore } from './attachments.ts'
import { CodexService } from './codex.ts'
import { SupervisorService } from './supervisor.ts'
import { BrowserRegistry } from './browsers.ts'
import { OneTimeKeyStore } from './one-time-key.ts'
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
  const keyFile = resolve(process.env.KANBAN_ONE_TIME_KEY_FILE ?? (process.env.KANBAN_DATA_DIR ? resolve(directory, 'one_time_key.json') : resolve(root, 'one_time_key.json')))
  const store = await BoardStore.open(directory)
  const agents = await AgentRegistry.open(directory)
  const attachments = await AttachmentStore.open(directory)
  const codex = await CodexService.open(directory, store, undefined, { attachments })
  const supervisor = await SupervisorService.open(directory, store, { codex, reviewLogDirectory: resolve(root, 'review_log') })
  const browsers = await BrowserRegistry.open(directory)
  const oneTimeKey = await OneTimeKeyStore.create(keyFile)
  const prodMode = process.argv.includes('--prod') || process.env.KANBAN_MODE === 'prod' || process.env.NODE_ENV === 'production'
  const web = prodMode
    ? await createStaticWebUi(root, resolve(root, 'dist'), directory, [keyFile])
    : await createWebUi(root, directory, port, [keyFile])
  const server = createBoardServer(store, web.middleware, { oneTimeKey, agents, attachments, codex, supervisor, browsers, onRestart: () => { void stop(restartExitCode) } })
  let stopping: Promise<void> | undefined
  function stop(code = 0) {
    return stopping ??= (async () => {
      server.closeAllConnections()
      await new Promise<void>((done) => server.close(() => done()))
      await web.close()
      await supervisor.close()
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
  server.listen(port, '127.0.0.1', () => {
    console.log(`Kanban${prodMode ? ' (prod)' : ''}: http://127.0.0.1:${port}`)
    console.log(`一次性配对码已写入: ${keyFile}`)
  })
}
