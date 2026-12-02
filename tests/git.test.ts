import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, mkdir, readFile, rename, rm, symlink, unlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { captureGitBaseline, projectGitOverview, projectGitPatch } from '../server/git.ts'
import { buildCodeReviewPrompt, safeGitSummary } from '../server/supervisor/prompts.ts'
import { BoardStore } from '../server/store.ts'
import { createBoardServer } from '../server/http.ts'
import { createDemoBoard } from '../src/data.ts'

const exec = promisify(execFile)
const git = (cwd: string, ...args: string[]) => exec('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, windowsHide: true })
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-git-'))
  const root = join(directory, 'repo')
  try {
    await mkdir(root)
    await git(root, 'init', '-q')
    await git(root, 'config', 'core.autocrlf', 'false')
    return { directory, root }
  } catch (error) { await rm(directory, { recursive: true, force: true }); throw error }
}

test('Git 查看：暂存/未暂存、中文空格、重命名、删除、二进制、大文件且不改索引', async () => {
  const { directory, root } = await fixture()
  try {
    for (const [name, text] of [['中文 空格.txt', 'before\n'], ['old.txt', 'rename\n'], ['delete.txt', 'delete\n'], ['huge.txt', 'old\n'], ['.gitattributes', '*.txt diff=custom\n']]) await writeFile(join(root, name), text)
    await writeFile(join(root, 'binary.bin'), Buffer.from([0, 1, 2]))
    await mkdir(join(root, 'tracked'))
    await writeFile(join(root, 'tracked', 'secret.txt'), 'inside\n')
    await git(root, 'add', '.')
    await git(root, '-c', 'user.name=Kanban test', '-c', 'user.email=kanban-test@example.invalid', 'commit', '-qm', 'test baseline')
    await writeFile(join(root, '中文 空格.txt'), 'staged\n')
    await git(root, 'add', '--', '中文 空格.txt')
    await writeFile(join(root, '中文 空格.txt'), 'unstaged\n')
    await git(root, 'mv', 'old.txt', '新 名称.txt')
    await unlink(join(root, 'delete.txt'))
    await writeFile(join(root, 'binary.bin'), Buffer.from([0, 4, 5]))
    await writeFile(join(root, 'huge.txt'), 'changed line\n'.repeat(20000))
    await writeFile(join(root, '[abc];新文件.txt'), '新增内容\n')
    await writeFile(join(root, 'large-new.txt'), '汉字内容\n'.repeat(40000))
    await writeFile(join(root, 'unknown.bin'), Buffer.from([0, 9, 2]))
    await git(root, 'config', 'diff.external', 'do-not-run-external-diff')
    await git(root, 'config', 'diff.custom.textconv', 'do-not-run-textconv')
    await git(root, 'config', 'core.fsmonitor', 'do-not-run-fsmonitor')
    await git(root, 'config', 'filter.custom.clean', 'do-not-run-clean-filter')
    await git(root, 'config', 'filter.custom.process', 'do-not-run-process-filter')
    await git(root, 'config', 'filter.custom.required', 'true')
    await writeFile(join(root, '.gitattributes'), '*.txt diff=custom filter=custom\n')
    const indexBefore = await readFile(join(root, '.git', 'index'))
    const board = await projectGitOverview(root)
    assert.ok(board.head)
    assert.deepEqual(board.files.find((file) => file.path === '中文 空格.txt')?.staged, { added: 1, deleted: 1 })
    assert.deepEqual(board.files.find((file) => file.path === '中文 空格.txt')?.unstaged, { added: 1, deleted: 1 })
    assert.equal(board.files.find((file) => file.path === '新 名称.txt')?.oldPath, 'old.txt')
    assert.equal(board.files.find((file) => file.path === 'binary.bin')?.unstaged?.added, null)
    const stagedPatch = await projectGitPatch(root, '中文 空格.txt', 'staged')
    assert.match(stagedPatch.text, /\+staged/)
    assert.equal(stagedPatch.version?.length, 64)
    assert.equal((await projectGitPatch(root, '中文 空格.txt', 'staged')).version, stagedPatch.version)
    assert.notEqual((await projectGitPatch(root, '中文 空格.txt', 'unstaged')).version, stagedPatch.version)
    assert.match(stagedPatch.text, /中文 空格.txt/)
    assert.match((await projectGitPatch(root, '中文 空格.txt', 'unstaged')).text, /\+unstaged/)
    assert.match((await projectGitPatch(root, '新 名称.txt', 'staged')).text, /rename from old.txt/)
    assert.match((await projectGitPatch(root, 'delete.txt', 'unstaged')).text, /-delete/)
    assert.equal((await projectGitPatch(root, 'binary.bin', 'unstaged')).binary, true)
    assert.equal((await projectGitPatch(root, 'unknown.bin', 'untracked')).binary, true)
    const huge = await projectGitPatch(root, 'huge.txt', 'unstaged')
    assert.equal(huge.truncated, true)
    assert.ok(huge.text.split('\n').length <= 2000)
    const largeNew = await projectGitPatch(root, 'large-new.txt', 'untracked')
    assert.equal(largeNew.truncated, true)
    assert.equal(largeNew.binary, false)
    assert.match((await projectGitPatch(root, '[abc];新文件.txt', 'untracked')).text, /\+新增内容/)
    assert.deepEqual(await readFile(join(root, '.git', 'index')), indexBefore)
    await assert.rejects(projectGitPatch(root, '../outside.txt', 'untracked'), /路径/)
    await assert.rejects(projectGitPatch(root, '.git/config', 'untracked'), /路径/)
    await assert.rejects(projectGitPatch(root, '中文 空格.txt', 'untracked'), /状态已改变/)
    await assert.rejects(projectGitPatch(root, 'not-changed.txt', 'staged'), /状态已改变/)
    await mkdir(join(root, 'child'))
    await assert.rejects(projectGitOverview(join(root, 'child')), /根目录/)
    const outside = join(directory, 'outside')
    await mkdir(outside); await writeFile(join(outside, 'secret.txt'), 'outside')
    await symlink(outside, join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
    await assert.rejects(projectGitPatch(root, 'escape/secret.txt', 'untracked'), /junction/)
    await rm(join(root, 'tracked'), { recursive: true })
    await symlink(outside, join(root, 'tracked'), process.platform === 'win32' ? 'junction' : 'dir')
    const linked = (await projectGitOverview(root)).files.find((file) => file.path === 'tracked/secret.txt')
    if (linked) { assert.equal(linked.unavailable, true); assert.equal(linked.unstaged, undefined) }
    await assert.rejects(projectGitPatch(root, 'tracked/secret.txt', 'unstaged'), /junction/)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('Git 初始仓库、无 Git 目录、文件数限制与 HTTP 人工范围', async () => {
  const { directory, root } = await fixture()
  const store = await BoardStore.open(join(directory, 'data'))
  const board = createDemoBoard()
  board.projects[0].path = root
  await store.replace(0, board)
  const server = createBoardServer(store, undefined, { uiKey: 'git-test' })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const endpoint = `${origin}/api/projects/${board.projects[0].id}/git`
  try {
    await writeFile(join(root, 'first.txt'), 'initial\n')
    await git(root, 'add', 'first.txt')
    const initial = await projectGitOverview(root)
    assert.equal(initial.head, null)
    assert.match((await projectGitPatch(root, 'first.txt', 'staged')).text, /\+initial/)
    await assert.rejects(projectGitOverview(directory), /无法读取 Git/)
    await assert.rejects(projectGitOverview('relative'), /绝对路径/)
    assert.equal((await fetch(endpoint)).status, 401)
    assert.equal((await fetch(endpoint, { headers: { Authorization: 'Bearer agent' } })).status, 403)
    const session = await fetch(`${origin}/api/pairing`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ key: 'git-test' }) })
    const cookie = session.headers.get('set-cookie')!.split(';')[0]
    const { csrf } = await session.json() as { csrf: string }
    const headers = { Cookie: cookie, 'X-Kanban-CSRF': csrf }
    assert.equal((await fetch(endpoint, { headers })).status, 200)
    assert.equal((await fetch(`${endpoint}?path=first.txt&mode=staged`, { headers })).status, 200)
    assert.equal((await fetch(`${endpoint}?path=../outside.txt&mode=untracked`, { headers })).status, 400)
    assert.equal((await fetch(`${endpoint}?root=..`, { headers })).status, 400)
    assert.equal((await fetch(`${endpoint}?path=first.txt&mode=commit`, { headers })).status, 400)
    assert.equal((await fetch(`${endpoint}?path=first.txt&mode=staged&root=..`, { headers })).status, 400)
    assert.equal((await fetch(`${origin}/api/projects/missing/git`, { headers })).status, 404)
    assert.equal((await fetch(endpoint, { method: 'POST', headers })).status, 404)
    for (let index = 0; index < 501; index++) await writeFile(join(root, `new-${index}.txt`), 'x')
    const limited = await projectGitOverview(root)
    assert.equal(limited.files.length, 500)
    assert.equal(limited.truncated, true)
  } finally {
    server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done()))
    await store.close(); await rm(directory, { recursive: true, force: true })
  }
})

test('Git 长路径批量重命名统计保留完整旧/新路径组', async () => {
  const { directory, root } = await fixture()
  try {
    const names = Array.from({ length: 100 }, (_, index) => `${index}-${'x'.repeat(115)}.txt`)
    for (const name of names) await writeFile(join(root, name), `content ${name}\n`)
    await git(root, 'add', '.')
    await git(root, '-c', 'user.name=Kanban test', '-c', 'user.email=kanban-test@example.invalid', 'commit', '-qm', 'rename baseline')
    for (const name of names) await rename(join(root, name), join(root, `new-${name}`))
    await git(root, 'add', '-A')
    const result = await projectGitOverview(root)
    assert.equal(result.files.length, names.length)
    for (const file of result.files) { assert.ok(file.oldPath); assert.deepEqual(file.staged, { added: 0, deleted: 0 }) }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('任务级轻量 Git 基线：准确区分启动前原有脏文件、本任务新增与本任务续改，并在审查/摘要中分组展示', async () => {
  const { directory, root } = await fixture()
  try {
    await writeFile(join(root, 'base-a.txt'), 'a1\n')
    await writeFile(join(root, 'base-b.txt'), 'b1\n')
    await git(root, 'add', '.')
    await git(root, '-c', 'user.name=Kanban test', '-c', 'user.email=kanban-test@example.invalid', 'commit', '-qm', 'initial')

    // 启动任务前仓库已有两个未提交文件（base-a.txt 和 pre-untracked.txt）
    await writeFile(join(root, 'base-a.txt'), 'a1\npreexisting-dirty\n')
    await writeFile(join(root, 'pre-untracked.txt'), 'preexisting-untracked\n')
    const baseline = await captureGitBaseline(root)
    assert.ok(baseline)
    assert.equal(baseline.files.length, 2)

    // 刚捕获基线且仅触碰文件 mtime 未改内容时：小文件仍归类为 preexisting，不产生误报
    const future = new Date(Date.now() + 60_000)
    await utimes(join(root, 'pre-untracked.txt'), future, future)
    const beforeTaskWork = await projectGitOverview(root, baseline)
    assert.equal(beforeTaskWork.baseline?.taskChangedCount, 0)
    assert.equal(beforeTaskWork.baseline?.preexistingCount, 2)
    assert.ok(beforeTaskWork.files.every((file) => file.baselineStatus === 'preexisting'))
    const zeroSummary = await safeGitSummary(root, baseline)
    assert.match(zeroSummary, /本任务新增\/修改 0 个文件/)

    // 任务期间：不动 pre-untracked.txt；续改 base-a.txt；新增改动 base-b.txt 与 task-new.txt
    await writeFile(join(root, 'base-a.txt'), 'a1\npreexisting-dirty\ntask-followup\n')
    await writeFile(join(root, 'base-b.txt'), 'b1\ntask-change\n')
    await writeFile(join(root, 'task-new.txt'), 'brand-new\n')

    const afterTaskWork = await projectGitOverview(root, baseline)
    assert.equal(afterTaskWork.baseline?.taskChangedCount, 3)
    assert.equal(afterTaskWork.baseline?.preexistingCount, 1)
    const statusOf = (name: string) => afterTaskWork.files.find((f) => f.path === name)?.baselineStatus
    assert.equal(statusOf('pre-untracked.txt'), 'preexisting')
    assert.equal(statusOf('base-a.txt'), 'task_modified')
    assert.equal(statusOf('base-b.txt'), 'task_new')
    assert.equal(statusOf('task-new.txt'), 'task_new')

    // 代码审查 Prompt 仅把本任务改动文件放入补丁区，启动前原有文件单独列在参考区
    const demoTask = createDemoBoard().tasks[0]
    const reviewPrompt = await buildCodeReviewPrompt(demoTask, root, undefined, baseline)
    assert.match(reviewPrompt, /【本任务期间改动补丁】/)
    assert.match(reviewPrompt, /task-new\.txt \(本任务新增/)
    assert.match(reviewPrompt, /base-a\.txt \(本任务续改/)
    assert.match(reviewPrompt, /【任务启动前已存在且未触碰的文件（非本任务产出，仅供参考）】[\s\S]*pre-untracked\.txt/)
    assert.equal(reviewPrompt.includes('--- 文件: pre-untracked.txt'), false)

    // HEAD 发生变化后，摘要与审查提示词必须显式提示基线漂移
    await git(root, 'add', 'task-new.txt')
    await git(root, '-c', 'user.name=Kanban test', '-c', 'user.email=kanban-test@example.invalid', 'commit', '-qm', 'new head')
    assert.match(await safeGitSummary(root, baseline), /分支或 HEAD 自基线.*已变化/)
    assert.match(await buildCodeReviewPrompt(demoTask, root, undefined, baseline), /分支或 HEAD 自基线.*已变化/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
