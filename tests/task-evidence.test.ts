import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, mkdir, readdir, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { TaskEvidenceStore } from '../server/task-evidence.ts'
import { captureGitContent } from '../server/git.ts'
import { BoardStore } from '../server/store.ts'
import { createBoardServer } from '../server/http.ts'
import { CodexService } from '../server/codex.ts'
import { executeAgentTool } from '../server/agents.ts'
import { buildCodeReviewPrompt } from '../server/supervisor/prompts.ts'
import { createDemoBoard } from '../src/data.ts'
import type { EvidenceComparison } from '../src/evidence-types.ts'
import type { GitPatch } from '../src/git-types.ts'

const exec = promisify(execFile)
const git = (cwd: string, ...args: string[]) => exec('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, windowsHide: true })
async function fixture(commit = true) {
  const root = await mkdtemp(join(tmpdir(), 'kanban-evidence-'))
  const repo = join(root, 'repo'), data = join(root, 'data')
  await mkdir(repo); await mkdir(data)
  await git(repo, 'init', '-q', '-b', 'main'); await git(repo, 'config', 'core.autocrlf', 'false')
  await writeFile(join(repo, '中文 空格.txt'), 'original\n')
  if (commit) {
    await git(repo, 'add', '.')
    await git(repo, '-c', 'user.name=Kanban test', '-c', 'user.email=kanban-test@example.invalid', 'commit', '-qm', 'fixture')
  }
  const evidence = await TaskEvidenceStore.open(data)
  const taskId = 'KB-001', projectId = 'kanban'
  const taskDirectory = join(data, 'task-evidence', createHash('sha256').update(`${projectId}\0${taskId}`).digest('hex'))
  const summary = () => evidence.summary(taskId, projectId, repo)
  const begin = (prior = false) => evidence.beginRound(taskId, projectId, repo, randomUUID(), prior)
  const close = async () => { await evidence.close(); await rm(root, { recursive: true, force: true }) }
  return { root, repo, data, evidence, taskId, projectId, taskDirectory, summary, begin, close }
}

test('阶段5：初始脏文件、本轮内容、暂存与未跟踪并存，保存/比较不改 index 或 HEAD', async () => {
  const f = await fixture()
  try {
    await writeFile(join(f.repo, '中文 空格.txt'), 'staged before\n'); await git(f.repo, 'add', '.')
    await writeFile(join(f.repo, '中文 空格.txt'), 'dirty before\n')
    const index = await readFile(join(f.repo, '.git', 'index'))
    const head = (await git(f.repo, 'rev-parse', 'HEAD')).stdout
    const runId = randomUUID()
    const start = await f.evidence.beginRound(f.taskId, f.projectId, f.repo, runId, false)
    assert.ok(start.start)
    await writeFile(join(f.repo, '中文 空格.txt'), 'round one\n')
    await writeFile(join(f.repo, 'new.txt'), 'new untracked\n')
    await f.evidence.finishRound(f.taskId, f.projectId, f.repo, runId, 'completed')
    const comparison = await f.evidence.compare(f.taskId, f.projectId, f.repo, 'round', runId) as EvidenceComparison
    const patch = await f.evidence.compare(f.taskId, f.projectId, f.repo, 'round', runId, '中文 空格.txt', comparison.version) as GitPatch
    assert.match(patch.text, /-dirty before/); assert.match(patch.text, /\+round one/); assert.doesNotMatch(patch.text, /staged before|\+original/)
    assert.equal(comparison.files.find((file) => file.path === 'new.txt')?.change, 'added')
    await writeFile(join(f.repo, '中文 空格.txt'), 'round two\n')
    const next = randomUUID()
    await f.evidence.beginRound(f.taskId, f.projectId, f.repo, next, true)
    await unlink(join(f.repo, 'new.txt'))
    await f.evidence.finishRound(f.taskId, f.projectId, f.repo, next, 'interrupted')
    assert.equal((await f.summary()).initial?.id, start.start.id)
    const old = await f.evidence.compare(f.taskId, f.projectId, f.repo, 'round', runId, '中文 空格.txt', comparison.version) as GitPatch
    assert.equal(old.text, patch.text)
    const latest = await f.evidence.compare(f.taskId, f.projectId, f.repo, 'round', next) as EvidenceComparison
    assert.equal(latest.files.find((file) => file.path === 'new.txt')?.change, 'deleted')
    assert.deepEqual(await readFile(join(f.repo, '.git', 'index')), index)
    assert.equal((await git(f.repo, 'rev-parse', 'HEAD')).stdout, head)
    const reopened = await TaskEvidenceStore.open(f.data)
    assert.equal((await reopened.summary(f.taskId, f.projectId, f.repo)).initial?.id, start.start.id)
    await reopened.close()
  } finally { await f.close() }
})

test('阶段5：敏感、忽略、二进制、链接、超限内容不留正文；BOM和无换行文本完整保存', async () => {
  const f = await fixture()
  try {
    await writeFile(join(f.repo, '.gitignore'), 'ignored.txt\n')
    await writeFile(join(f.repo, 'ignored.txt'), 'IGNORED_SECRET')
    await git(f.repo, 'add', '-f', 'ignored.txt')
    await writeFile(join(f.repo, '.env'), 'ENV_SECRET')
    await writeFile(join(f.repo, 'private.pem'), 'PRIVATE_KEY_SECRET')
    await writeFile(join(f.repo, 'binary.bin'), Buffer.from([0, 1, 2]))
    await writeFile(join(f.repo, 'large.txt'), 'x'.repeat(256 * 1024 + 1))
    await writeFile(join(f.repo, 'bom.txt'), '\ufeffno newline')
    const outside = join(f.root, 'outside'); await mkdir(outside); await writeFile(join(outside, 'secret.txt'), 'LINK_SECRET')
    await symlink(outside, join(f.repo, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
    const content = await captureGitContent(f.repo)
    for (const name of ['.env', 'private.pem', 'ignored.txt', 'binary.bin', 'large.txt']) assert.ok(content.entries.find((entry) => entry.path === name)?.excluded, name)
    assert.equal([...content.contents.values()].includes('\ufeffno newline'), true)
    assert.equal([...content.contents.values()].some((text) => /ENV_SECRET|PRIVATE_KEY_SECRET|IGNORED_SECRET|LINK_SECRET/.test(text)), false)
    const initial = await f.begin(); assert.ok(initial.start?.partial)
    const blobs = await readdir(join(f.taskDirectory, 'blobs'))
    for (const blob of blobs) assert.doesNotMatch(await readFile(join(f.taskDirectory, 'blobs', blob), 'utf8'), /ENV_SECRET|PRIVATE_KEY_SECRET|IGNORED_SECRET|LINK_SECRET/)
  } finally { await f.close() }
})

test('阶段5：旧任务不伪造初始基线；断线恢复不以恢复时工作区冒充结束快照', async () => {
  const f = await fixture()
  try {
    const runId = randomUUID()
    await f.evidence.beginRound(f.taskId, f.projectId, f.repo, runId, true)
    await writeFile(join(f.repo, '中文 空格.txt'), 'changed while disconnected\n')
    const result = await f.evidence.finishRound(f.taskId, f.projectId, f.repo, runId, 'completed', true)
    assert.equal(result.end, undefined); assert.match(result.error!, /同步/)
    const summary = await f.summary()
    assert.equal(summary.initial, undefined); assert.match(summary.initialUnavailable!, /历史执行/)
    await assert.rejects(f.evidence.compare(f.taskId, f.projectId, f.repo, 'initial'), /不能用当前工作区/)
    await assert.rejects(f.evidence.compare(f.taskId, f.projectId, f.repo, 'round', runId), /不能用当前工作区/)
  } finally { await f.close() }
})

test('阶段5：内容版本核对、HEAD变化、路径隔离及清理版本保护和重试幂等', async () => {
  const f = await fixture()
  try {
    const initial = await f.begin(); assert.ok(initial.start)
    assert.equal((await f.evidence.check(f.taskId, f.projectId, f.repo, initial.start)).state, 'matching')
    const old = await f.summary()
    const observed = await f.evidence.observe(f.taskId, f.projectId, f.repo); assert.ok(observed)
    await assert.rejects(f.evidence.clear(f.taskId, f.projectId, f.repo, old.revision, randomUUID()), /清单已变化/)
    await writeFile(join(f.repo, '中文 空格.txt'), 'changed\n')
    assert.equal((await f.evidence.check(f.taskId, f.projectId, f.repo, observed)).state, 'changed')
    const comparison = await f.evidence.compare(f.taskId, f.projectId, f.repo, 'initial') as EvidenceComparison
    await writeFile(join(f.repo, '中文 空格.txt'), 'changed again\n')
    await assert.rejects(f.evidence.compare(f.taskId, f.projectId, f.repo, 'initial', undefined, '中文 空格.txt', comparison.version), /刷新历史差异/)
    assert.equal((await f.evidence.checkId('KB-other', f.projectId, f.repo, observed.id)).state, 'unavailable')
    await assert.rejects(f.evidence.summary(f.taskId, f.projectId, f.root), /不同目录/)
    await git(f.repo, '-c', 'user.name=Kanban test', '-c', 'user.email=kanban-test@example.invalid', 'commit', '--allow-empty', '-qm', 'head changed')
    assert.equal((await f.evidence.check(f.taskId, f.projectId, f.repo, initial.start)).state, 'changed')
    const revision = (await f.summary()).revision, operation = randomUUID()
    await f.evidence.clear(f.taskId, f.projectId, f.repo, revision, operation)
    assert.equal((await f.summary()).initial, undefined)
    assert.equal((await f.evidence.check(f.taskId, f.projectId, f.repo, observed)).state, 'unavailable')
    const next = await f.begin(true); assert.ok(next.start)
    await f.evidence.clear(f.taskId, f.projectId, f.repo, revision, operation)
    assert.equal((await f.summary()).rounds.length, 1, '相同清理请求重试不能删除后来新增的轮次')
    assert.equal((await f.summary()).initial, undefined, '清理后不能重建原始基线')
  } finally { await f.close() }
})

test('阶段5：无初始提交、重命名和15天/5轮回收，初始基线及未结束轮次保留', async () => {
  const f = await fixture(false)
  try {
    const runId = randomUUID()
    const first = await f.evidence.beginRound(f.taskId, f.projectId, f.repo, runId, false); assert.ok(first.start)
    await git(f.repo, 'add', '.')
    await git(f.repo, 'mv', '中文 空格.txt', 'renamed.txt')
    await f.evidence.finishRound(f.taskId, f.projectId, f.repo, runId, 'failed')
    const comparison = await f.evidence.compare(f.taskId, f.projectId, f.repo, 'round', runId) as EvidenceComparison
    assert.equal(comparison.beforeHead, null)
    assert.deepEqual(comparison.files.map((file) => file.change).sort(), ['added', 'deleted'])
    const manifestFile = join(f.taskDirectory, 'manifest.json')
    const manifest = JSON.parse(await readFile(manifestFile, 'utf8'))
    const recent = manifest.rounds[0]
    manifest.rounds = Array.from({ length: 8 }, (_, index) => ({ ...recent, runId: randomUUID(), startedAt: Date.now() - 10000 + index, finishedAt: index === 0 ? Date.now() - 16 * 24 * 60 * 60 * 1000 : Date.now() - 10000 + index }))
    const retainedIds = manifest.rounds.slice(-5).map((round: { runId: string }) => round.runId)
    const unfinished = { runId: randomUUID(), startedAt: Date.now() - 16 * 24 * 60 * 60 * 1000 }
    manifest.rounds.push(unfinished)
    await writeFile(manifestFile, JSON.stringify(manifest))
    const summary = await f.summary()
    assert.deepEqual(summary.rounds.map((round) => round.runId), [...retainedIds, unfinished.runId].reverse()); assert.equal(summary.initial?.id, first.start.id)
    assert.match(summary.policy, /最多各 5 条、到期 15 天/)
    assert.ok(await readFile(join(f.taskDirectory, `${first.start.id}.json`)))
    const observations = []
    for (let index = 0; index < 6; index++) {
      const ref = await f.evidence.observe(f.taskId, f.projectId, f.repo); assert.ok(ref)
      observations.push(ref.id)
    }
    const saved = JSON.parse(await readFile(manifestFile, 'utf8'))
    assert.deepEqual(saved.observations.map((ref: { id: string }) => ref.id), observations.slice(-5))
  } finally { await f.close() }
})

test('阶段5：清单或正文损坏不能得到一致结论，也不覆盖原始记录', async () => {
  const f = await fixture()
  try {
    await writeFile(join(f.repo, '中文 空格.txt'), 'dirty initial\n')
    const first = await f.begin(); assert.ok(first.start)
    const blob = (await readdir(join(f.taskDirectory, 'blobs')))[0]
    await writeFile(join(f.taskDirectory, 'blobs', blob), 'tampered')
    assert.equal((await f.evidence.check(f.taskId, f.projectId, f.repo, first.start)).state, 'unavailable')
    const comparison = await f.evidence.compare(f.taskId, f.projectId, f.repo, 'initial') as EvidenceComparison
    await writeFile(join(f.repo, '中文 空格.txt'), 'new\n')
    const changed = await f.evidence.compare(f.taskId, f.projectId, f.repo, 'initial') as EvidenceComparison
    await assert.rejects(f.evidence.compare(f.taskId, f.projectId, f.repo, 'initial', undefined, '中文 空格.txt', changed.version), /历史内容/)
    assert.ok(comparison.before.id)
    const file = join(f.taskDirectory, 'manifest.json')
    await writeFile(file, '{ damaged')
    await assert.rejects(f.summary(), /历史内容/)
    await assert.rejects(f.begin(true), /历史内容/)
    assert.equal(await readFile(file, 'utf8'), '{ damaged')
  } finally { await f.close() }
})

test('阶段5：报告只绑定服务观察版本；HTTP拒绝未配对、Agent、跨任务引用及未确认清理', async () => {
  const f = await fixture()
  const board = await BoardStore.open(f.data)
  const value = createDemoBoard(); value.projects[0].path = f.repo; value.tasks = [{ ...value.tasks[0], status: 'todo', targetBranch: 'main' }]
  await board.replace(0, value)
  const task = board.snapshot().tasks[0]
  const codex = await CodexService.open(f.data, board, async () => { throw new Error('不应调用模型') })
  const server = createBoardServer(board, undefined, { codex, uiKey: 'evidence-test' })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const endpoint = `${origin}/api/tasks/${task.id}/evidence`
  try {
    const actor = { id: randomUUID(), label: 'test', projectIds: [task.projectId] }
    const report = { taskId: task.id, expectedVersion: task.version!, operationId: randomUUID(), summary: 'reported', changedFiles: [], verification: [{ command: 'not executed by service', result: 'passed', details: 'agent claim' }], remainingIssues: [] }
    await executeAgentTool(board, actor, 'taskboard_execution_report', report, undefined, codex.evidence)
    const stored = board.snapshot().tasks[0].activity.find((entry) => entry.id === report.operationId)!.report!
    assert.ok(stored.contentEvidence)
    await assert.rejects(executeAgentTool(board, actor, 'taskboard_execution_report', { ...report, contentEvidence: stored.contentEvidence }, undefined, codex.evidence))
    assert.equal((await fetch(endpoint)).status, 401)
    assert.equal((await fetch(endpoint, { headers: { Authorization: 'Bearer agent' } })).status, 403)
    const paired = await fetch(`${origin}/api/pairing`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ key: 'evidence-test' }) })
    const cookie = paired.headers.get('set-cookie')!.split(';')[0], { csrf } = await paired.json() as { csrf: string }
    const headers = { Cookie: cookie, 'X-Kanban-CSRF': csrf, 'Content-Type': 'application/json' }
    assert.equal((await fetch(endpoint, { headers })).status, 200)
    assert.equal((await fetch(`${endpoint}/check?id=${stored.contentEvidence.id}`, { headers })).status, 200)
    assert.equal((await fetch(`${endpoint}/compare?view=initial&cwd=..`, { headers })).status, 400)
    assert.equal((await fetch(`${endpoint}/clear`, { method: 'POST', headers, body: '{}' })).status, 400)
    assert.equal((await fetch(`${endpoint}/clear`, { method: 'POST', headers: { Cookie: cookie }, body: '{}' })).status, 403)
    assert.equal((await fetch(`${origin}/api/tasks/missing/evidence`, { headers })).status, 404)
    const summary = await codex.evidence.summary(task.id, task.projectId, f.repo)
    let release!: () => void
    ;(codex.evidence as unknown as { queue: Promise<void> }).queue = new Promise<void>((done) => { release = done })
    const pending = codex.clearTaskEvidence(task.id, task.projectId, f.repo, summary.revision, randomUUID(), board.snapshot().tasks[0].version!)
    const rejected = assert.rejects(pending, /任务或实际目录已更新/)
    await new Promise<void>((done) => setImmediate(done))
    await board.mutate(undefined, (draft) => { draft.tasks[0].title = '清理排队期间已更新' })
    release(); await rejected
    assert.equal((await codex.evidence.checkId(task.id, task.projectId, f.repo, stored.contentEvidence.id)).state, 'matching')
  } finally {
    server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done()))
    await codex.close(); await board.close(); await f.close()
  }
})

test('阶段5：启动清理自有临时明文及无清单孤儿，未知文件保留', async () => {
  const f = await fixture()
  try {
    await f.begin(); await f.evidence.close()
    const temporary = join(f.taskDirectory, 'diff-abc123')
    await mkdir(temporary); await writeFile(join(temporary, 'before.txt'), 'temporary secret')
    await writeFile(join(f.taskDirectory, 'manifest.json.' + randomUUID() + '.tmp'), 'unfinished')
    const orphan = join(f.data, 'task-evidence', 'a'.repeat(64))
    await mkdir(join(orphan, 'blobs'), { recursive: true })
    await writeFile(join(orphan, 'blobs', 'b'.repeat(64) + '.txt'), 'orphan secret')
    await writeFile(join(orphan, randomUUID() + '.json'), '{}')
    await writeFile(join(orphan, 'keep.txt'), 'unknown file')
    const reopened = await TaskEvidenceStore.open(f.data)
    try {
      assert.equal((await readdir(f.taskDirectory)).some((name) => name.startsWith('diff-') || name.endsWith('.tmp')), false)
      assert.deepEqual(await readdir(join(orphan, 'blobs')), [])
      assert.deepEqual((await readdir(orphan)).sort(), ['blobs', 'keep.txt'])
      assert.ok((await reopened.summary(f.taskId, f.projectId, f.repo)).initial)
    } finally { await reopened.close() }
  } finally { await f.close() }
})

test('阶段5：启动及到期定时回收无需人工访问，初始基线仍保留', async () => {
  const f = await fixture()
  try {
    const id = randomUUID()
    await f.evidence.beginRound(f.taskId, f.projectId, f.repo, id, false)
    await f.evidence.finishRound(f.taskId, f.projectId, f.repo, id, 'completed')
    await f.evidence.close()
    const file = join(f.taskDirectory, 'manifest.json')
    const manifest = JSON.parse(await readFile(file, 'utf8'))
    manifest.rounds[0].finishedAt = Date.now() - 15 * 86400000 + 300
    manifest.observations = [{ ...manifest.initial, capturedAt: Date.now() - 16 * 86400000 }]
    await writeFile(file, JSON.stringify(manifest))
    const reopened = await TaskEvidenceStore.open(f.data)
    try {
      assert.equal(JSON.parse(await readFile(file, 'utf8')).observations.length, 0)
      for (let attempt = 0; attempt < 100; attempt++) {
        if (!JSON.parse(await readFile(file, 'utf8')).rounds.length) break
        await new Promise((done) => setTimeout(done, 20))
      }
      const after = JSON.parse(await readFile(file, 'utf8'))
      assert.equal(after.rounds.length, 0); assert.equal(after.initial.id, manifest.initial.id)
    } finally { await reopened.close() }
  } finally { await f.close() }
})

test('阶段5：读取请求满队列仍登记轮次终态，不永久保留未结束轮次', async () => {
  const f = await fixture()
  try {
    const id = randomUUID()
    await f.evidence.beginRound(f.taskId, f.projectId, f.repo, id, false)
    await new Promise<void>((done) => setImmediate(done))
    let release!: () => void
    ;(f.evidence as unknown as { queue: Promise<void> }).queue = new Promise<void>((done) => { release = done })
    const reads = Array.from({ length: 12 }, () => f.summary())
    const ended = f.evidence.finishRound(f.taskId, f.projectId, f.repo, id, 'failed', true)
    release(); await Promise.all(reads); await ended
    const round = (await f.summary()).rounds[0]
    assert.ok(round.finishedAt); assert.equal(round.end, undefined)
  } finally { await f.close() }
})

test('阶段5：旧任务缺历史仍提供独立当前 Git 差异，不冒充历史范围', async () => {
  const f = await fixture()
  try {
    await writeFile(join(f.repo, '中文 空格.txt'), 'old task dirty text\n')
    const context = await f.evidence.reviewContext(f.taskId, f.projectId, f.repo)
    const prompt = await buildCodeReviewPrompt(createDemoBoard().tasks[0], f.repo, undefined, undefined, '', context)
    assert.match(prompt, /历史快照缺失/)
    assert.match(prompt, /当前工作区相对 Git 的差异/)
    assert.match(prompt, /\+old task dirty text/)
    assert.match(prompt, /不证明作者归属/)
  } finally { await f.close() }
})

test('阶段5：清理清单已提交但正文回收失败，相同请求重试完成回收', async () => {
  const f = await fixture()
  try {
    await writeFile(join(f.repo, '中文 空格.txt'), 'dirty initial\n')
    await f.begin()
    const revision = (await f.summary()).revision, operation = randomUUID()
    const store = f.evidence as unknown as { unlinkOwned: (path: string) => Promise<void> }
    const unlink = store.unlinkOwned.bind(store)
    store.unlinkOwned = async (path) => { if (path.endsWith('.txt')) throw new Error('模拟回收中断'); return unlink(path) }
    await assert.rejects(f.evidence.clear(f.taskId, f.projectId, f.repo, revision, operation), /模拟回收中断/)
    assert.equal(JSON.parse(await readFile(join(f.taskDirectory, 'blobs').replace(/blobs$/, 'manifest.json'), 'utf8')).lastClearId, operation)
    assert.ok((await readdir(join(f.taskDirectory, 'blobs'))).length)
    store.unlinkOwned = unlink
    await f.evidence.clear(f.taskId, f.projectId, f.repo, revision, operation)
    assert.deepEqual(await readdir(join(f.taskDirectory, 'blobs')), [])
  } finally { await f.close() }
})

test('阶段5升级：超500已跟踪文件大仓库增量快照，不漏检字典序后段业务文件且不复制干净文件', async () => {
  const f = await fixture()
  try {
    await mkdir(join(f.repo, '3rdparty'), { recursive: true })
    await mkdir(join(f.repo, 'src'), { recursive: true })
    for (let i = 0; i < 550; i++) {
      await writeFile(join(f.repo, '3rdparty', `dep_${String(i).padStart(3, '0')}.h`), `// header ${i}\n`)
    }
    for (let i = 550; i < 600; i++) {
      await writeFile(join(f.repo, 'src', `biz_${i}.ts`), `export const v${i} = 'initial-${i}'\n`)
    }
    await writeFile(join(f.repo, '.env.example'), 'PORT=5173\n')
    await git(f.repo, 'add', '.')
    await git(f.repo, '-c', 'user.name=Kanban test', '-c', 'user.email=kanban-test@example.invalid', 'commit', '-qm', 'large repo baseline')

    await writeFile(join(f.repo, '.env.local'), 'SECRET_TOKEN=alpha\n')
    const runId = randomUUID()
    const started = await f.evidence.beginRound(f.taskId, f.projectId, f.repo, runId, false)
    assert.ok(started.start)
    assert.equal(started.start.overflow, undefined)
    // 干净文件由 HEAD 锚定，blobs 目录不拷贝 600 个干净文件，且不存储 .env.local 明文
    assert.deepEqual(await readdir(join(f.taskDirectory, 'blobs')), [])

    await writeFile(join(f.repo, 'src', 'biz_599.ts'), "export const v599 = 'updated-599'\n")
    await unlink(join(f.repo, 'src', 'biz_598.ts'))
    await writeFile(join(f.repo, 'src', 'new_600.ts'), "export const v600 = 'created'\n")
    await f.evidence.finishRound(f.taskId, f.projectId, f.repo, runId, 'completed')

    const blobsAfter = await readdir(join(f.taskDirectory, 'blobs'))
    assert.equal(blobsAfter.length, 2, '仅存储修改与新增的 2 个脏文件正文')

    const roundDiff = await f.evidence.compare(f.taskId, f.projectId, f.repo, 'round', runId) as EvidenceComparison
    assert.deepEqual(roundDiff.files, [
      { path: '.env.local', change: 'unavailable' },
      { path: 'src/biz_598.ts', change: 'deleted' },
      { path: 'src/biz_599.ts', change: 'modified' },
      { path: 'src/new_600.ts', change: 'added' },
    ])
    const modPatch = await f.evidence.compare(f.taskId, f.projectId, f.repo, 'round', runId, 'src/biz_599.ts', roundDiff.version) as GitPatch
    assert.match(modPatch.text, /-export const v599 = 'initial-599'/)
    assert.match(modPatch.text, /\+export const v599 = 'updated-599'/)
    const delPatch = await f.evidence.compare(f.taskId, f.projectId, f.repo, 'round', runId, 'src/biz_598.ts', roundDiff.version) as GitPatch
    assert.match(delPatch.text, /-export const v598 = 'initial-598'/)

    // 审查观察与第 599 号文件、排除敏感文件的后续改动均能被 check() 捕获
    const observed = await f.evidence.observe(f.taskId, f.projectId, f.repo)
    assert.ok(observed)
    assert.equal((await f.evidence.check(f.taskId, f.projectId, f.repo, observed)).state, 'matching')

    await writeFile(join(f.repo, 'src', 'biz_599.ts'), "export const v599 = 'tampered-after-review'\n")
    assert.equal((await f.evidence.check(f.taskId, f.projectId, f.repo, observed)).state, 'changed')

    await writeFile(join(f.repo, 'src', 'biz_599.ts'), "export const v599 = 'updated-599'\n")
    assert.equal((await f.evidence.check(f.taskId, f.projectId, f.repo, observed)).state, 'matching')

    await writeFile(join(f.repo, '.env.local'), 'SECRET_TOKEN=rotated\n')
    assert.equal((await f.evidence.check(f.taskId, f.projectId, f.repo, observed)).state, 'changed', '排除正文的敏感文件改动也触发 changed')
  } finally { await f.close() }
})

test('阶段5升级：脏文件超过500上限或旧版超500残缺快照均强制降级为 unavailable', async () => {
  const f = await fixture()
  try {
    // 1. 兼容旧版磁盘无 mode 且 fileCount > 500 的残缺快照：不得误判 matching
    const legacyObserved = await f.evidence.observe(f.taskId, f.projectId, f.repo)
    assert.ok(legacyObserved)
    const snapPath = join(f.taskDirectory, `${legacyObserved.id}.json`)
    const snapJson = JSON.parse(await readFile(snapPath, 'utf8'))
    delete snapJson.mode
    snapJson.fileCount = 650
    snapJson.ref.partial = true
    const { gitContentVersion } = await import('../server/git.ts')
    snapJson.ref.version = gitContentVersion(snapJson.cwd, snapJson.branch, snapJson.head, snapJson.entries, 650)
    await writeFile(snapPath, JSON.stringify(snapJson))
    const manifestPath = join(f.taskDirectory, 'manifest.json')
    const manifestJson = JSON.parse(await readFile(manifestPath, 'utf8'))
    manifestJson.observations[0] = snapJson.ref
    await writeFile(manifestPath, JSON.stringify(manifestJson))
    const legacyCheck = await f.evidence.check(f.taskId, f.projectId, f.repo, snapJson.ref)
    assert.equal(legacyCheck.state, 'unavailable')
    assert.match(legacyCheck.reason, /未覆盖范围/)

    // 1b. 旧版快照（fileCount <= 500）含无 stateDigest 的排除项（如 .env）时，check() 也必须降级为 unavailable
    snapJson.fileCount = 10
    snapJson.entries.push({ path: '.env', excluded: '忽略项或敏感路径，不采集' })
    snapJson.ref.excluded = 1
    snapJson.ref.partial = true
    snapJson.ref.version = gitContentVersion(snapJson.cwd, snapJson.branch, snapJson.head, snapJson.entries, 10)
    await writeFile(snapPath, JSON.stringify(snapJson))
    manifestJson.observations[0] = snapJson.ref
    await writeFile(manifestPath, JSON.stringify(manifestJson))
    assert.equal((await f.evidence.check(f.taskId, f.projectId, f.repo, snapJson.ref)).state, 'unavailable')

    // 2. 新版超过 500 个未提交文件触发 overflow：check() 必须返回 unavailable
    await mkdir(join(f.repo, 'dirty_batch'), { recursive: true })
    for (let i = 0; i < 505; i++) {
      await writeFile(join(f.repo, 'dirty_batch', `u_${i}.txt`), `u${i}\n`)
    }
    const overflowRef = await f.evidence.observe(f.taskId, f.projectId, f.repo)
    assert.ok(overflowRef)
    assert.equal(overflowRef.overflow, true)
    const overflowCheck = await f.evidence.check(f.taskId, f.projectId, f.repo, overflowRef)
    assert.equal(overflowCheck.state, 'unavailable')
  } finally { await f.close() }
})
