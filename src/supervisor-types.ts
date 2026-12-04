import type { Status, Urgency } from './data.ts'
import type { TaskCoordination } from './task-coordination.ts'
import type { ContentEvidence, EvidenceCheck } from './evidence-types.ts'

export const MAX_SUPERVISOR_PROMPT_SHORTCUTS = 4
export const MAX_SUPERVISOR_PROMPT_TITLE = 10
export const MAX_SUPERVISOR_PROMPT_LENGTH = 10_000
export const REVIEW_COOLDOWN_MS = 3 * 60_000

export interface SupervisorPromptShortcut {
  id: string
  title: string
  prompt: string
}

export interface SupervisorConfig {
  enabled: boolean
  model: string
  reviewerModel: string
  autoReviewOnInReview: boolean
  maxReworkCycles: number
  executionStartIntervalSeconds?: number
  executionCooldownSeconds?: number
  reviewCooldownSeconds?: number
  promptShortcuts: SupervisorPromptShortcut[]
}

export const DEFAULT_SUPERVISOR_CONFIG: SupervisorConfig = {
  enabled: true,
  model: 'default',
  reviewerModel: 'default',
  autoReviewOnInReview: false,
  maxReworkCycles: 2,
  promptShortcuts: [],
}

export type ReviewSeverity = 'blocker' | 'major' | 'minor' | 'suggestion'

export const REVIEW_PRIORITY: Record<ReviewSeverity, number> = { blocker: 0, major: 1, minor: 2, suggestion: 3 }

export interface CodeReviewFinding {
  severity: ReviewSeverity
  file?: string
  line?: string
  issue: string
  suggestion: string
  reason?: string
  impact?: string
  verification?: string
}

export interface CodeReviewReport {
  verdict: 'pass' | 'changes_requested' | 'needs_evidence'
  summary: string
  findings: CodeReviewFinding[]
  verificationNotes?: string
  limitations?: string
  evidenceRequests?: string[]
}

export type CodeReviewStatus = 'queued' | 'running' | 'completed' | 'failed'

export interface CodeReviewRun {
  contentEvidence?: ContentEvidence
  evidenceCheck?: EvidenceCheck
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
  startedAt?: number
  threadId?: string
  output: string
  report?: CodeReviewReport
  error?: string
  reportPath?: string
  observedCommands?: string[]
}

export type SupervisorProposalKind = 'optimize_task' | 'create_task'
export type SupervisorProposalStatus = 'pending' | 'applied' | 'dismissed'

export interface SupervisorProposal {
  coordination?: TaskCoordination
  taskVersion?: number
  coordinationTaskVersion?: number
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
