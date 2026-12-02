import type { GitMode } from './git-types.ts'

export interface DiffLine {
  text: string
  kind: 'meta' | 'hunk' | 'added' | 'deleted' | 'context'
  oldLine?: number
  newLine?: number
  hunk?: string
}

// 只有完整 hunk 内的行才有位置；文件头、二进制提示等不能充当代码行。
export function parseUnifiedDiff(text: string): DiffLine[] {
  let oldLine = 0, newLine = 0, oldLeft = 0, newLeft = 0, hunk = ''
  return text.split('\n').map((text): DiffLine => {
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text)
    if (match) {
      oldLine = Number(match[1]); oldLeft = Number(match[2] ?? 1)
      newLine = Number(match[3]); newLeft = Number(match[4] ?? 1); hunk = text
      return { text, kind: 'hunk' }
    }
    if (text.startsWith('diff --git ')) { oldLeft = 0; newLeft = 0; hunk = '' }
    if (text.startsWith('-') && oldLeft > 0 && hunk) {
      oldLeft--; return { text, kind: 'deleted', oldLine: oldLine++, hunk }
    }
    if (text.startsWith('+') && newLeft > 0 && hunk) {
      newLeft--; return { text, kind: 'added', newLine: newLine++, hunk }
    }
    if (text.startsWith(' ') && oldLeft > 0 && newLeft > 0 && hunk) {
      oldLeft--; newLeft--
      return { text, kind: 'context', oldLine: oldLine++, newLine: newLine++, hunk }
    }
    return { text, kind: 'meta' }
  })
}

export interface DiffFeedback {
  id: string
  taskId: string
  projectId: string
  path: string
  oldPath?: string
  mode: GitMode
  side: 'old' | 'new'
  line: number
  hunk: string
  context: string
  version: string
  comment: string
  state: 'current' | 'stale' | 'unchecked'
}

export const DIFF_MODE_LABELS = { staged: '已暂存', unstaged: '未暂存', untracked: '未跟踪' }
export const MAX_DIFF_FEEDBACK = 20
export function formatDiffFeedback(items: readonly DiffFeedback[]): string {
  return ['人工 Diff 反馈（工作区相对 Git；基线分类不能证明作者归属）', ...items.map((item, i) => [
    `${i + 1}. ${item.taskId} · ${item.oldPath ? `${item.oldPath} → ` : ''}${item.path} · ${DIFF_MODE_LABELS[item.mode]} · ${item.side === 'old' ? '旧' : '新'}侧:${item.line}`,
    `差异版本：${item.version} · ${item.state === 'current' ? '导出前已核对差异' : item.state === 'stale' ? '已过期，须重新定位' : '尚未核对'}`,
    item.hunk, '原始上下文：', item.context, `人工意见：${item.comment}`,
  ].join('\n'))].join('\n\n')
}
