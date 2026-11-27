import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isPathInside, samePath, writeJsonAtomic, writeTextAtomic } from '../server/fs-atomic.ts'
import { createDemoBoard } from '../src/data.ts'

test('writeTextAtomic / writeJsonAtomic 支持原子覆盖且失败时不遗留临时文件', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kanban-fs-atomic-'))
  try {
    const file = join(dir, 'sample.json')
    await writeJsonAtomic(file, { a: 1, b: 'ok' }, { trailingNewline: true })
    const raw = await readFile(file, 'utf8')
    assert.ok(raw.endsWith('\n'))
    assert.deepEqual(JSON.parse(raw), { a: 1, b: 'ok' })

    await writeTextAtomic(file, '{"a":2}')
    assert.equal(await readFile(file, 'utf8'), '{"a":2}')
    assert.deepEqual(await readdir(dir), ['sample.json'])

    // 目标为目录时 rename 失败，且不能残留 .tmp 文件
    const blocked = join(dir, 'blocked-dir')
    await mkdir(blocked)
    await assert.rejects(writeJsonAtomic(blocked, { fail: true }))
    const entries = await readdir(dir)
    assert.equal(entries.some((name) => name.endsWith('.tmp')), false)
  } finally {
    await rm(dir, { recursive: true })
  }
})

test('samePath / isPathInside 路径规范化与越界校验正确，演示项目不含硬编码本机路径', () => {
  assert.equal(samePath(join('a', 'b', '..'), 'a'), true)
  assert.equal(isPathInside(join('root', 'sub'), join('root', 'sub', 'item.json')), true)
  assert.equal(isPathInside(join('root', 'sub'), join('root', 'sub', '..notes.txt')), true)
  assert.equal(isPathInside(join('root', 'sub'), join('root', 'sub')), false)
  assert.equal(isPathInside(join('root', 'sub'), join('root', 'sub-other', 'item.json')), false)
  assert.equal(isPathInside(join('root', 'sub'), join('root', '..', 'escape.json')), false)

  const demo = createDemoBoard()
  for (const project of demo.projects) {
    assert.equal(project.path, '')
  }
})
