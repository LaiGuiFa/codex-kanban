import test from 'node:test'
import assert from 'node:assert/strict'
import childProcess, { execFile } from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { promisify } from 'node:util'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { assertTaskBranch, projectGitBranches } from '../server/git.ts'
import { BoardError, BoardStore } from '../server/store.ts'
import { CodexService } from '../server/codex.ts'
import { createBoardServer } from '../server/http.ts'
import { createDemoBoard, validateBoard } from '../src/data.ts'

const exec = promisify(execFile)
const git = (cwd: string, ...args: string[]) => exec('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], { cwd, windowsHide: true })
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-branches-'))
  const root = join(directory, 'repo')
  await mkdir(root)
  await git(root, 'init', '-q', '-b', 'main')
  const commit = () => git(root, '-c', 'user.name=Kanban test', '-c', 'user.email=kanban-test@example.invalid', 'commit', '-qm', 'branch fixture', '--allow-empty')
  return { directory, root, commit }
}

test('KB-017：Git 进程无法启动时分支 API、保存和执行均明确报错，不降级为非 Git', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-branches-error-'))
  await mkdir(join(directory, '.git'))
  await writeFile(join(directory, 'user.txt'), '人工未提交内容\n')
  const store = await BoardStore.open(directory)
  const board = createDemoBoard()
  board.projects = [{ ...board.projects[0], path: directory }]
  board.tasks = [{ ...board.tasks[0], status: 'todo' }]
  await store.replace(0, board)
  let connections = 0
  const service = await CodexService.open(directory, store, async () => { connections++; throw new Error('不应连接 Codex') })
  const server = createBoardServer(store, undefined, { uiKey: 'branch-error-test', codex: service })
  const read = t.mock.method(childProcess, 'execFile', () => { throw Object.assign(new Error('spawn EPERM'), { code: 'EPERM' }) })
  syncBuiltinESMExports()
  try {
    assert.equal((await projectGitBranches('')).state, 'non_git')
    assert.equal(read.mock.callCount(), 0)
    await assert.rejects(projectGitBranches(directory), (error: unknown) => error instanceof BoardError && error.code === 'git_read' && /Git 安装、仓库权限和状态/.test(error.message))
    const before = store.snapshot()
    await assert.rejects(store.mutate(undefined, (draft) => { draft.tasks[0].targetBranch = 'main' }), /无法读取 Git 仓库/)
    await assert.rejects(service.start(board.tasks[0].id, {
      operationId: randomUUID(), expectedVersion: before.tasks[0].version!, model: 'default',
      permission: 'read-only', approval: 'never', fullAccessConfirmed: false,
    }), /无法读取 Git 仓库/)
    assert.equal(connections, 0)
    assert.deepEqual(service.list(board.tasks[0].id), [])
    assert.deepEqual(store.snapshot(), before)
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    const pair = await fetch(`${origin}/api/pairing`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ key: 'branch-error-test' }) })
    const headers = { Cookie: pair.headers.get('set-cookie')!.split(';')[0], 'X-Kanban-CSRF': (await pair.json() as { csrf: string }).csrf }
    const response = await fetch(`${origin}/api/projects/kanban/git/branches`, { headers })
    assert.equal(response.status, 400)
    const error = await response.json() as { error: string; message: string }
    assert.equal(error.error, 'git_read')
    assert.match(error.message, /无法读取 Git 仓库/)
    assert.equal(await readFile(join(directory, 'user.txt'), 'utf8'), '人工未提交内容\n')
  } finally {
    read.mock.restore(); syncBuiltinESMExports()
    server.closeAllConnections(); if (server.listening) await new Promise<void>((done) => server.close(() => done()))
    await service.close(); await store.close(); await rm(directory, { recursive: true, force: true })
  }
})

test('KB-017：合法分支末尾的 Unicode 空白保持原样，可识别并通过执行校验', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-branches-unicode-'))
  await mkdir(join(directory, '.git'))
  const branch = 'feature/中文\u3000'
  const read = t.mock.method(childProcess, 'execFile', (...parameters: unknown[]) => {
    const args = parameters[1] as string[]
    const callback = parameters[3] as (error: Error | null, stdout: Buffer) => void
    const output = args.includes('--show-toplevel') ? directory : args.includes('--is-inside-work-tree') ? 'true'
      : args.includes('symbolic-ref') || args.includes('for-each-ref') ? `refs/heads/${branch}` : args.includes('HEAD^{commit}') ? 'a'.repeat(40) : undefined
    if (output === undefined) throw new Error(`不应执行其他 Git 命令：${args.join(' ')}`)
    queueMicrotask(() => callback(null, Buffer.from(`${output}\n`)))
    return {} as ReturnType<typeof execFile>
  })
  syncBuiltinESMExports()
  try {
    assert.deepEqual(await projectGitBranches(directory), { state: 'ready', currentBranch: branch, branches: [branch] })
    await assert.doesNotReject(assertTaskBranch(directory, branch))
    await assert.rejects(assertTaskBranch(directory, branch.trim()), /不存在或已删除/)
  } finally {
    read.mock.restore(); syncBuiltinESMExports()
    await rm(directory, { recursive: true, force: true })
  }
})

test('KB-017：本地分支只读识别，无提交、分离 HEAD、非 Git、子目录和损坏仓库明确区分', async () => {
  const f = await fixture()
  try {
    assert.deepEqual(await projectGitBranches(''), { state: 'non_git', currentBranch: null, branches: [] })
    assert.equal((await projectGitBranches(f.directory)).state, 'non_git')
    assert.deepEqual(await projectGitBranches(f.root), { state: 'unborn', currentBranch: 'main', branches: [] })
    await assert.rejects(assertTaskBranch(f.root, undefined), /尚无提交/)
    await f.commit()
    await git(f.root, 'branch', 'feature/中文')
    await git(f.root, 'tag', 'main')
    await writeFile(join(f.root, 'dirty.txt'), 'staged\n')
    await git(f.root, 'add', 'dirty.txt')
    await writeFile(join(f.root, 'dirty.txt'), 'worktree\n')
    const index = await readFile(join(f.root, '.git', 'index'))
    const info = await projectGitBranches(f.root)
    assert.deepEqual(info, { state: 'ready', currentBranch: 'main', branches: ['feature/中文', 'main'] })
    await mkdir(join(f.root, 'child'))
    assert.deepEqual(await projectGitBranches(join(f.root, 'child')), info)
    await assert.rejects(assertTaskBranch(f.root, undefined), /明确确认并保存目标分支/)
    await assert.rejects(assertTaskBranch(f.root, 'feature/中文'), /当前分支「main」.*目标分支「feature\/中文」.*人工切换/)
    await assert.doesNotReject(assertTaskBranch(f.root, 'feature/中文', false))
    await assert.rejects(assertTaskBranch(f.root, 'deleted'), /不存在或已删除/)
    assert.equal((await git(f.root, 'branch', '--show-current')).stdout.trim(), 'main')
    assert.deepEqual(await readFile(join(f.root, '.git', 'index')), index)
    assert.equal(await readFile(join(f.root, 'dirty.txt'), 'utf8'), 'worktree\n')
    await git(f.root, 'checkout', '--detach', '-q', 'refs/heads/main')
    assert.equal((await projectGitBranches(f.root)).state, 'detached')
    await assert.rejects(assertTaskBranch(f.root, 'main'), /分离 HEAD/)
    await writeFile(join(f.root, '.git', 'HEAD'), 'broken HEAD\n')
    await assert.rejects(projectGitBranches(f.root), /无法读取.*Git/)
    await assert.rejects(projectGitBranches(join(f.directory, 'missing')), /目录不存在或无法访问/)
    await assert.rejects(projectGitBranches('relative'), /绝对路径/)
    await assert.rejects(assertTaskBranch(f.directory, 'main'), /无法识别为 Git 仓库/)
  } finally { await rm(f.directory, { recursive: true, force: true }) }
})

test('KB-017：分支持久化、校验本地存在性，开始后退回及重启均不能改绑或清除', async () => {
  const f = await fixture()
  const directory = join(f.directory, 'data')
  let store = await BoardStore.open(directory)
  try {
    await f.commit()
    await git(f.root, 'branch', 'other')
    const board = createDemoBoard()
    board.projects = [{ ...board.projects[0], path: f.root }]
    board.tasks = [{ ...board.tasks[0], status: 'todo', targetBranch: 'other' }]
    await store.replace(0, board)
    assert.equal(store.snapshot().tasks[0].targetBranch, 'other')
    assert.equal((await git(f.root, 'branch', '--show-current')).stdout.trim(), 'main')
    await store.mutate(undefined, (draft) => { draft.tasks[0].targetBranch = 'main'; draft.tasks[0].status = 'in_progress' })
    await store.mutate(undefined, (draft) => { draft.tasks[0].status = 'todo' })
    const before = store.snapshot()
    for (const branch of ['other', undefined]) {
      await assert.rejects(store.mutate(undefined, (draft) => { draft.tasks[0].targetBranch = branch }), /目标分支已锁定/)
      assert.deepEqual(store.snapshot(), before)
    }
    await store.close()
    store = await BoardStore.open(directory)
    assert.equal(store.snapshot().tasks[0].targetBranch, 'main')
    await assert.rejects(store.mutate(undefined, (draft) => { draft.tasks[0].targetBranch = 'other' }), /目标分支已锁定/)
    // 删除已绑定分支后仍可保留任务，执行时明确阻止，不重绑当前分支。
    await git(f.root, 'checkout', '-q', 'other')
    await git(f.root, 'branch', '-D', 'main')
    await assert.rejects(assertTaskBranch(f.root, store.snapshot().tasks[0].targetBranch), /不存在或已删除/)
    await store.mutate(undefined, (draft) => { draft.tasks[0].title = '仍可编辑需求' })
    assert.equal(store.snapshot().tasks[0].targetBranch, 'main')
    const fresh = { ...store.snapshot().tasks[0], id: 'new', status: 'todo' as const, activity: [], projectSnapshot: undefined, targetBranch: 'missing' }
    await assert.rejects(store.mutate(undefined, (draft) => { draft.tasks.push(fresh) }), /不存在或已删除/)
    for (const targetBranch of ['', null, 42, 'main\nother']) {
      assert.throws(() => validateBoard({ ...before, tasks: [{ ...before.tasks[0], targetBranch }] }), /invalid target branch/)
    }
  } finally { await store.close(); await rm(f.directory, { recursive: true, force: true }) }
})

test('KB-017：分支 API 复用人工认证与项目快照，保存拒绝无效分支和绕过锁定', async () => {
  const f = await fixture()
  const store = await BoardStore.open(join(f.directory, 'data'))
  const server = createBoardServer(store, undefined, { uiKey: 'branch-test' })
  try {
    await f.commit()
    await git(f.root, 'branch', 'other')
    const board = createDemoBoard()
    board.projects = [{ ...board.projects[0], path: f.root }]
    board.tasks = [{ ...board.tasks[0], status: 'todo', targetBranch: 'main' }]
    await store.replace(0, board)
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    const endpoint = `${origin}/api/projects/kanban/git/branches`
    assert.equal((await fetch(endpoint)).status, 401)
    assert.equal((await fetch(endpoint, { headers: { Authorization: 'Bearer agent' } })).status, 403)
    const session = await fetch(`${origin}/api/pairing`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ key: 'branch-test' }) })
    assert.equal(session.status, 200, await session.clone().text())
    const headers = { Cookie: session.headers.get('set-cookie')!.split(';')[0], 'X-Kanban-CSRF': (await session.json() as { csrf: string }).csrf, 'Content-Type': 'application/json' }
    assert.equal((await fetch(endpoint, { headers: { Cookie: headers.Cookie } })).status, 403)
    const info = await fetch(endpoint, { headers })
    assert.equal(info.status, 200)
    assert.deepEqual(await info.json(), { state: 'ready', currentBranch: 'main', branches: ['main', 'other'] })
    assert.equal((await fetch(`${endpoint}?path=..`, { headers })).status, 400)
    assert.equal((await fetch(`${endpoint}?taskId=missing`, { headers })).status, 404)
    const put = (value: ReturnType<BoardStore['snapshot']>) => fetch(`${origin}/api/board`, { method: 'PUT', headers, body: JSON.stringify({ operationId: randomUUID(), expectedRevision: value.revision, board: value }) })
    const invalid = store.snapshot()
    invalid.tasks[0].targetBranch = 'missing'
    assert.equal((await put(invalid)).status, 409)
    await store.mutate(undefined, (draft) => { draft.tasks[0].status = 'in_progress' })
    await store.mutate(undefined, (draft) => { draft.projects[0].path = f.directory })
    assert.equal((await (await fetch(endpoint, { headers })).json() as { state: string }).state, 'non_git')
    const snapshot = await fetch(`${endpoint}?taskId=${board.tasks[0].id}`, { headers })
    assert.equal((await snapshot.json() as { currentBranch: string }).currentBranch, 'main')
    const rebind = store.snapshot()
    rebind.tasks[0].targetBranch = 'other'
    const rejected = await put(rebind)
    assert.equal(rejected.status, 409)
    assert.equal((await rejected.json() as { error: string }).error, 'task_branch_locked')
  } finally {
    server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done()))
    await store.close(); await rm(f.directory, { recursive: true, force: true })
  }
})
