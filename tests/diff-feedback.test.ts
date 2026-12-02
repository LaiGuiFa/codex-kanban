import test from 'node:test'
import assert from 'node:assert/strict'
import { formatDiffFeedback, parseUnifiedDiff, type DiffFeedback } from '../src/diff-feedback.ts'

test('统一 Diff 使用真实旧新行号，跨 hunk、零计数、无末尾换行和文件头不漂移', () => {
  const rows = parseUnifiedDiff('diff --git a/旧 名.txt b/新 名.txt\n--- a/旧 名.txt\n+++ b/新 名.txt\n@@ -10,3 +20,3 @@ name\n keep\n-old\n+new\n last\n@@ -40,0 +51,2 @@\n+a\n+b\n\\ No newline at end of file\n@@ -70,1 +80,0 @@\n-end')
  assert.deepEqual(rows.filter((row) => row.kind === 'context').map((row) => [row.oldLine, row.newLine]), [[10, 20], [12, 22]])
  assert.deepEqual(rows.filter((row) => row.kind === 'added').map((row) => row.newLine), [21, 51, 52])
  assert.deepEqual(rows.filter((row) => row.kind === 'deleted').map((row) => row.oldLine), [11, 70])
  assert.equal(rows[2].newLine, undefined)
  assert.equal(rows.at(-3)?.kind, 'meta')
})

test('意见汇总保留任务、改名路径、差异类型、侧、行号、上下文及版本，过期不能冒充已核对', () => {
  const item: DiffFeedback = { id: 'f', taskId: 'KB-001', projectId: 'p', path: '中文 名.txt', oldPath: 'old.txt', mode: 'staged', side: 'old', line: 12, hunk: '@@ -10,3 +20,2 @@', context: '-old', version: 'version-a', comment: '核对删除', state: 'stale' }
  const text = formatDiffFeedback([item])
  for (const expected of ['KB-001', 'old.txt → 中文 名.txt', '已暂存', '旧侧:12', '-old', 'version-a', '核对删除', '已过期']) assert.ok(text.includes(expected))
  assert.ok(!text.includes('导出前已核对'))
})
