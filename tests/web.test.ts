import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { createWebUi } from '../server/web.ts'
import { BoardStore } from '../server/store.ts'
import { createBoardServer } from '../server/http.ts'

test('默认/自定义含 glob 字符的数据目录不被静态服务公开，图标保持可用', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kanban-web-'))
  const directory = join(root, 'public', 'data[local]')
  await mkdir(directory, { recursive: true })
  await writeFile(join(root, 'index.html'), '<html><body>test</body></html>')
  await writeFile(join(root, 'public/favicon.svg'), '<svg></svg>')
  await writeFile(join(root, 'safe.js'), 'export const message = "PUBLIC-MODULE"')
  await writeFile(join(root, 'one_time_key.json'), '{"key":"ONE-TIME-SECRET","createdAt":"2026-11-25T09:30:00+08:00","used":false}')
  await writeFile(join(directory, 'secret.txt'), 'PRIVATE-LEDGER')
  const alias = join(root, 'linked-data')
  await symlink(directory, alias, 'junction')
  const store = await BoardStore.open(alias)
  const web = await createWebUi(root, alias, 0, [join(root, 'one_time_key.json')])
  const server = createBoardServer(store, web.middleware, { uiKey: 'test' })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  try {
    for (const path of ['/data%5Blocal%5D/secret.txt', '/public/data%5Blocal%5D/secret.txt', '/linked-data/secret.txt', `/@fs/${directory.replaceAll('\\', '/')}/secret.txt`, '/@id//linked-data/secret.txt?raw&import', '/@id//public/data%5Blocal%5D/secret.txt?raw&import', `/@id/${directory.replaceAll('\\', '/')}/secret.txt?raw&import`]) {
      const response = await fetch(`${origin}${path}`)
      assert.equal((await response.text()).includes('PRIVATE-LEDGER'), false, path)
    }
    for (const path of ['/one_time_key.json', `/@fs/${root.replaceAll('\\', '/')}/one_time_key.json`, '/@id//one_time_key.json?raw&import', `/@id/${root.replaceAll('\\', '/')}/one_time_key.json?raw&import`]) {
      const response = await fetch(`${origin}${path}`)
      assert.equal((await response.text()).includes('ONE-TIME-SECRET'), false, path)
    }
    assert.equal(await (await fetch(`${origin}/favicon.svg`)).text(), '<svg></svg>')
    assert.equal((await (await fetch(`${origin}/safe.js`)).text()).includes('PUBLIC-MODULE'), true)
  } finally {
    server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done()))
    await web.close(); await store.close(); await rm(root, { recursive: true })
  }
})
