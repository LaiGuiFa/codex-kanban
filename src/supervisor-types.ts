import type { Status, Urgency } from './data.ts'

export interface SupervisorConfig {
  enabled: boolean
  model: string
  reviewerModel: string
  autoReviewOnInReview: boolean
  maxReworkCycles: number
}

export const DEFAULT_SUPERVISOR_CONFIG: SupervisorConfig = {
  enabled: true,
  model: 'default',
  reviewerModel: 'default',
  autoReviewOnInReview: false,
  maxReworkCycles: 2,
}

export type ReviewSeverity = 'blocker' | 'major' | 'minor' | 'suggestion'

export interface CodeReviewFinding {
  severity: ReviewSeverity
  file?: string
  line?: string
  issue: string
  suggestion: string
}

export interface CodeReviewReport {
  verdict: 'pass' | 'changes_requested'
  summary: string
  findings: CodeReviewFinding[]
  verificationNotes?: string
}

export type CodeReviewStatus = 'running' | 'completed' | 'failed'

export interface CodeReviewRun {
  id: string
  taskId: string
  projectId: string
  taskVersion: number
  title: string
  cwd: string
  model: string
  effectiveModel?: string
  status: CodeReviewStatus
  createdAt: number
  updatedAt: number
  threadId?: string
  output: string
  report?: CodeReviewReport
  error?: string
}

export type SupervisorProposalKind = 'optimize_task' | 'create_task'
export type SupervisorProposalStatus = 'pending' | 'applied' | 'dismissed'

export interface SupervisorProposal {
  id: string
  kind: SupervisorProposalKind
  status: SupervisorProposalStatus
  createdAt: number
  summary: string
  taskId?: string
  projectId?: string
  title?: string
  description?: string
  checklist?: string[]
  targetStatus?: 'saved' | 'todo'
  urgency?: Urgency
  modelId?: string
  appliedTaskId?: string
}

export interface SupervisorAction {
  kind: 'move_task' | 'comment'
  taskId: string
  from?: Status
  to?: Status
  detail: string
}

export type SupervisorTrigger = 'chat' | 'run_completed' | 'review_completed'

export interface SupervisorMessage {
  id: string
  role: 'user' | 'supervisor' | 'system'
  trigger?: SupervisorTrigger
  taskId?: string
  text: string
  createdAt: number
  actions?: SupervisorAction[]
  proposals?: SupervisorProposal[]
  needsAttention?: boolean
  error?: string
}

export interface SupervisorState {
  config: SupervisorConfig
  busy: boolean
  activeReason?: string
  threadId?: string
  effectiveModel?: string
  unreadCount: number
  messages: SupervisorMessage[]
  reviews: CodeReviewRun[]
  reworkCounts: Record<string, number>
}
