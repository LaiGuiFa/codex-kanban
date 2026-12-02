import type { GitBaseline } from './git-types.ts'
import type { Attachment } from './data.ts'
import type { ContentEvidence } from './evidence-types.ts'

export const CODEX_PERMISSIONS = {
  'read-only': '只读',
  'workspace-write': '工作区写入',
  'danger-full-access': '全权限',
} as const
export type CodexPermission = keyof typeof CODEX_PERMISSIONS
export type CodexApproval = 'never' | 'on-request'
export type CodexRunStatus = 'queued' | 'starting' | 'running' | 'waiting_approval' | 'completed' | 'failed' | 'interrupted' | 'disconnected'
export const CODEX_RUN_LABELS: Record<CodexRunStatus, string> = {
  queued: '排队等待中', starting: '正在连接', running: '执行中', waiting_approval: '等待人工审批', completed: '本轮已结束',
  failed: '执行失败', interrupted: '已停止', disconnected: '连接中断，需同步',
}
export function reasoningEffortLabel(effort?: string): string {
  const labels: Record<string, string> = { none: '无', minimal: '极低', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高', ultra: '极限' }
  return effort ? Object.hasOwn(labels, effort) ? `${labels[effort]}（${effort}）` : effort : '跟随 Codex 配置'
}
export interface CodexModel {
  id: string
  name: string
  isDefault: boolean
  supportedReasoningEfforts?: { reasoningEffort: string; description: string }[]
  defaultReasoningEffort?: string
}
export interface CodexStart {
  operationId: string
  expectedVersion: number
  model: string
  reasoningEffort?: string
  permission: CodexPermission
  approval: CodexApproval
  fullAccessConfirmed: boolean
  parentRunId?: string
  message?: string
  includeComments?: boolean
  includeTextAttachments?: boolean
}
export interface CodexPromptPreview {
  prompt: string
  includedComments: number
  includedAttachments: string[]
  skippedAttachments: string[]
  imageAttachments: Attachment[]
}
export interface CodexRun {
  id: string
  taskId: string
  projectId: string
  taskVersion: number
  postLaunchTaskVersion?: number
  title: string
  cwd: string
  targetBranch?: string
  createdAt: number
  updatedAt: number
  status: CodexRunStatus
  requested: { model: string; permission: CodexPermission; approval: CodexApproval; reasoningEffort?: string }
  effective?: { model: string; cwd: string; approval: string; reviewer: string; sandbox: Record<string, unknown> }
  turnPolicy?: Record<string, unknown>
  threadId?: string
  turnId?: string
  parentRunId?: string
  prompt: string
  imageAttachments?: Attachment[]
  output: string
  truncated: boolean
  events: { time: number; text: string }[]
  error?: string
  pendingApprovals: { id: string; method: string; details: string }[]
  queuedAt?: number
  queuePosition?: number
  earliestStartAt?: number
  queueReason?: string
  gitBaseline?: GitBaseline
  evidenceStart?: ContentEvidence
  evidenceEnd?: ContentEvidence
  evidenceError?: string
}

export interface CodexQueueSnapshot {
  maxConcurrent: number
  cooldownMs: number
  inProgressCount: number
  activeRunCount: number
  coolingSlots: { id: string; taskId: string; readyAt: number }[]
  queuedRuns: {
    runId: string
    taskId: string
    projectId: string
    title: string
    position: number
    queuedAt: number
    earliestStartAt?: number
    reason: string
  }[]
  nextReadyAt?: number
}
