import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { createStaticWebUi, createWebUi } from '../server/web.ts'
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
  await mkdir(join(root, 'review_log'))
  await writeFile(join(root, 'review_log', 'report.md'), 'PRIVATE-REVIEW')
  await symlink(join(root, 'review_log'), join(root, 'review-alias'), 'junction')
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
    for (const path of ['/review_log/report.md', '/review_log/report.md?raw&import', '/review-alias/report.md', `/@fs/${root.replaceAll('\\', '/')}/review_log/report.md`, '/@id//review_log/report.md?raw&import']) {
      const response = await fetch(`${origin}${path}`)
      assert.equal(response.status, 403, path)
      assert.equal((await response.text()).includes('PRIVATE-REVIEW'), false, path)
    }
    assert.equal(await (await fetch(`${origin}/favicon.svg`)).text(), '<svg></svg>')
    assert.equal((await (await fetch(`${origin}/safe.js`)).text()).includes('PUBLIC-MODULE'), true)
  } finally {
    server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done()))
    await web.close(); await store.close(); await rm(root, { recursive: true })
  }
})

test('生产静态托管模式：正确托管 dist 产物、缓存头与 SPA 回退，拦截路径穿越、符号链接越界和私有文件', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kanban-static-web-'))
  const dataDir = join(root, '.kanban')
  const distDir = join(root, 'dist')
  await mkdir(dataDir, { recursive: true })
  const store = await BoardStore.open(dataDir)
  try {
    // 缺少 dist/index.html 时给出明确构建提示
    await assert.rejects(createStaticWebUi(root, distDir, dataDir, [join(root, 'one_time_key.json')]), /npm run build/)

    await mkdir(join(distDir, 'assets'), { recursive: true })
    await mkdir(join(root, 'public'), { recursive: true })
    await writeFile(join(distDir, 'index.html'), '<!doctype html><html><body>PROD-SPA</body></html>')
    await writeFile(join(distDir, 'assets', 'app-abc123.js'), 'console.log("PROD-ASSET")')
    await writeFile(join(root, 'public', 'favicon.svg'), '<svg>prod</svg>')
    await writeFile(join(root, 'one_time_key.json'), '{"key":"TOP-SECRET"}')
    await writeFile(join(dataDir, 'secret.txt'), 'PRIVATE-DATA')
    await writeFile(join(distDir, '.env'), 'SECRET-DOTENV')
    await symlink(dataDir, join(distDir, 'linked-private'), 'junction')

    const web = await createStaticWebUi(root, distDir, dataDir, [join(root, 'one_time_key.json')])
    const server = createBoardServer(store, web.middleware, { uiKey: 'static-test' })
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    try {
      const home = await fetch(`${origin}/`)
      assert.equal(home.status, 200)
      assert.match(await home.text(), /PROD-SPA/)
      assert.equal(home.headers.get('cache-control'), 'no-cache')
      assert.equal(home.headers.get('x-frame-options'), 'DENY')
      assert.equal(home.headers.get('referrer-policy'), 'no-referrer')

      const asset = await fetch(`${origin}/assets/app-abc123.js`)
      assert.equal(asset.status, 200)
      assert.match(asset.headers.get('cache-control') ?? '', /immutable/)
      assert.match(await asset.text(), /PROD-ASSET/)

      const spaRoute = await fetch(`${origin}/workspace/tasks`)
      assert.equal(spaRoute.status, 200)
      assert.match(await spaRoute.text(), /PROD-SPA/)

      assert.equal(await (await fetch(`${origin}/favicon.svg`)).text(), '<svg>prod</svg>')
      assert.equal((await fetch(`${origin}/assets/missing.js`)).status, 404)

      for (const blocked of [
        '/one_time_key.json',
        '/%2e%2e/one_time_key.json',
        '/.env',
        '/linked-private/secret.txt',
        '/@fs/' + dataDir.replaceAll('\\', '/') + '/secret.txt',
        '/@id//one_time_key.json',
      ]) {
        const res = await fetch(`${origin}${blocked}`)
        const body = await res.text()
        assert.ok(res.status === 403 || res.status === 404, `${blocked} -> ${res.status}`)
        assert.equal(body.includes('TOP-SECRET'), false, blocked)
        assert.equal(body.includes('PRIVATE-DATA'), false, blocked)
        assert.equal(body.includes('SECRET-DOTENV'), false, blocked)
      }
    } finally {
      server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done()))
      await web.close()
    }
  } finally {
    await store.close(); await rm(root, { recursive: true })
  }
})
