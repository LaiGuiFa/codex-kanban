import type { CodexRun, CodexRunStatus } from './codex-types.ts'
import type { Task } from './data.ts'

export interface ExecutionSummary {
  taskId: string
  runId: string
  turnId?: string
  status: CodexRunStatus
  updatedAt: number
  pendingApprovalCount: number
  approvalKey?: string
  queuePosition?: number
  // 原始错误、命令、审批正文和路径不进入摘要。
  reason?: string
}

const liveStatuses = new Set(['queued', 'starting', 'running', 'waiting_approval', 'disconnected'])
export function selectExecutionRun<T extends Pick<CodexRun, 'id' | 'status' | 'createdAt' | 'updatedAt' | 'pendingApprovals'>>(runs: readonly T[]): T | undefined {
  const rank = (run: T) => run.pendingApprovals.length > 0 || run.status === 'waiting_approval' ? 2 : liveStatuses.has(run.status) ? 1 : 0
  return [...runs].sort((a, b) => rank(b) - rank(a) || b.createdAt - a.createdAt || b.updatedAt - a.updatedAt || b.id.localeCompare(a.id))[0]
}

export function summarizeExecution(run: CodexRun): ExecutionSummary {
  return {
    taskId: run.taskId, runId: run.id, turnId: run.turnId, status: run.status,
    updatedAt: run.updatedAt, pendingApprovalCount: run.pendingApprovals.length,
    approvalKey: run.pendingApprovals.map((approval) => approval.id).sort().join(','),
    queuePosition: run.queuePosition,
    reason: run.status === 'disconnected' ? '结果尚未确认，请同步历史'
      : run.status === 'failed' ? '请打开执行面板核对原因'
        : run.status === 'queued' ? '等待依赖、目录或执行名额' : undefined,
  }
}

export type AttentionFilter = 'all' | 'approval' | 'failed' | 'sync' | 'acceptance'
export const ATTENTION_LABELS: Record<AttentionFilter, string> = { all: '全部执行状态', approval: '待审批', failed: '失败', sync: '需同步', acceptance: '待验收' }
export function matchesAttention(task: Task, summary: ExecutionSummary | undefined, filter: AttentionFilter): boolean {
  if (filter === 'all') return true
  if (filter === 'acceptance') return task.status === 'in_acceptance'
  if (filter === 'approval') return Boolean(summary && (summary.pendingApprovalCount > 0 || summary.status === 'waiting_approval'))
  return summary?.status === (filter === 'failed' ? 'failed' : 'disconnected')
}
