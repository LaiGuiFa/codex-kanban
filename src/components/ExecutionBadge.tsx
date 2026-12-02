import { CODEX_RUN_LABELS } from '../codex-types'
import type { ExecutionSummary } from '../execution-overview'
import { relativeTime } from './ui'

export function ExecutionBadge({ summary, onOpen }: { summary?: ExecutionSummary; onOpen: () => void }) {
  if (!summary) return null
  return <button type="button" className={`execution-badge execution-${summary.status}`} title={summary.reason} onClick={(event) => { event.stopPropagation(); onOpen() }}>
    {summary.pendingApprovalCount > 0 ? `待审批（${summary.pendingApprovalCount}）` : CODEX_RUN_LABELS[summary.status]}
    {summary.queuePosition ? ` · 第 ${summary.queuePosition} 位` : ''} · 最近活动 {relativeTime(summary.updatedAt)}
  </button>
}
