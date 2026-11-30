import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { writeReviewLog } from '../server/supervisor/review-log.ts'
import { codeReviewReportSchema } from '../server/supervisor/schemas.ts'
import type { CodeReviewRun } from '../src/supervisor-types.ts'

test('审查 MD 按时间与安全标题命名，同毫秒同标题不覆盖，失败也留存且不视为通过', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanban-review-log-'))
  const review: CodeReviewRun = {
    id: 'review-test', taskId: 'KB-001', projectId: 'test', taskVersion: 3,
    title: '../修复:<越权>|?*\\测试', cwd: directory, model: 'test',
    createdAt: Date.now(), updatedAt: Date.now(), status: 'completed', output: '',
    report: { verdict: 'pass', summary: '未发现可报告问题', findings: [], limitations: '仅静态审查，未运行测试。' },
    observedCommands: ['git diff --stat'],
  }
  try {
    const logDir = join(directory, 'review_log')
    const paths = await Promise.all([writeReviewLog(logDir, review), writeReviewLog(logDir, review)])
    assert.notEqual(paths[0], paths[1])
    assert.equal(dirname(paths[0]), logDir)
    assert.match(basename(paths[0]), /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}-\d{3}-.+-审查结果\.md$/)
    assert.doesNotMatch(basename(paths[0]), /[<>:"/\\|?*]/)
    const markdown = await readFile(paths[0], 'utf8')
    assert.match(markdown, /任务版本：3/)
    assert.match(markdown, /不代表人工验收通过/)
    assert.match(markdown, /git diff --stat/)
    assert.match(markdown, /未运行测试/)
    const failed = await writeReviewLog(logDir, { ...review, status: 'failed', error: '模拟连接中断', report: undefined })
    assert.match(await readFile(failed, 'utf8'), /审查失败，不能视为通过/)
    assert.equal((await readdir(logDir)).length, 3)
    const alias = join(directory, 'linked-log')
    await symlink(logDir, alias, 'junction')
    await assert.rejects(writeReviewLog(alias, review), /目录包含链接/)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('新问题报告必须有相对路径、有效行号范围和分别填写的证据字段', () => {
  const finding = { severity: 'major', file: 'src/auth.ts', line: '10-12', issue: '缺少认证', suggestion: '增加检查', reason: '空凭证未被拦截', impact: '越权', verification: '人工检查返回 401' }
  const report = { verdict: 'changes_requested', summary: '发现问题', findings: [finding] }
  assert.equal(codeReviewReportSchema.safeParse(report).success, true)
  for (const fields of [{ file: undefined }, { file: '' }, { file: '../secret' }, { file: 'C:\\secret' }, { line: undefined }, { line: '' }, { line: '0' }, { line: '12-10' }, { reason: undefined }, { impact: '' }, { verification: '' }]) {
    assert.equal(codeReviewReportSchema.safeParse({ ...report, findings: [{ ...finding, ...fields }] }).success, false, JSON.stringify(fields))
  }
})
