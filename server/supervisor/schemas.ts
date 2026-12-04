import { z } from 'zod'
import { validCoordination, type TaskCoordination } from '../../src/task-coordination.ts'
import {
  isValidModelId,
  MAX_CHECKLIST_ITEMS,
  MAX_CHECKLIST_TEXT,
  STATUSES,
  type Status,
} from '../../src/data.ts'
import {
  MAX_SUPERVISOR_PROMPT_LENGTH,
  MAX_SUPERVISOR_PROMPT_SHORTCUTS,
  MAX_SUPERVISOR_PROMPT_TITLE,
  type CodeReviewRun,
  type SupervisorConfig,
  type SupervisorMessage,
} from '../../src/supervisor-types.ts'

export const MAX_MESSAGES = 100
export const MAX_REVIEWS = 50
export const MAX_OUTPUT = 64_000
export const TURN_TIMEOUT_MS = 5 * 60_000
export const SUPERVISOR_SOURCE = { kind: 'agent' as const, id: 'supervisor', label: '主管' }
export const CONTEXT_DIR_NAME = 'context'
export const CONTEXT_TASKS_DIR_NAME = 'tasks'
export const CONTEXT_SUMMARY_REL = `${CONTEXT_DIR_NAME}/board-summary.json`

export const messageText = (error: unknown) =>
  (error instanceof Error ? error.message.slice(0, 2000) : '主管服务操作失败。')

export const statusLabel = (status: Status) =>
  STATUSES.find((entry) => entry.id === status)?.label ?? status

export const promptShortcutSchema = z.object({
  title: z.string().trim().min(1, '请输入提示词标题。').max(MAX_SUPERVISOR_PROMPT_TITLE, `标题不能超过 ${MAX_SUPERVISOR_PROMPT_TITLE} 个字。`),
  prompt: z.string().min(1).max(MAX_SUPERVISOR_PROMPT_LENGTH).refine((value) => value.trim().length > 0, '请输入提示词内容。'),
}).strict()

export const supervisorConfigPatchSchema = z.object({
  enabled: z.boolean().optional(),
  model: z.string().trim().refine(isValidModelId, '主管模型标识无效。').optional(),
  reviewerModel: z.string().trim().refine(isValidModelId, '审查模型标识无效。').optional(),
  autoReviewOnInReview: z.boolean().optional(),
  maxReworkCycles: z.number().int().min(1).max(10).optional(),
  executionStartIntervalSeconds: z.number().int().min(0).max(1800).optional(),
  executionCooldownSeconds: z.number().int().min(0).max(3600).optional(),
  reviewCooldownSeconds: z.number().int().min(0).max(1800).optional(),
  addPromptShortcut: promptShortcutSchema.optional(),
  removePromptShortcutId: z.string().uuid().optional(),
}).strict()

export const supervisorChatSchema = z.object({
  message: z.string().trim().min(1, '请输入要发送给主管的消息。').max(10_000),
  taskId: z.string().trim().min(1).max(100).optional(),
}).strict()

export const supervisorResetSchema = z.object({
  clearMessages: z.boolean().optional(),
}).strict()

const supervisorMoveTarget = z.enum(['saved', 'todo', 'in_progress', 'in_review', 'in_acceptance'])

export const supervisorTurnResponseSchema = z.object({
  reply: z.string().trim().min(1).max(20_000),
  needsAttention: z.boolean().optional(),
  actions: z.array(z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('move_task'),
      taskId: z.string().trim().min(1).max(100),
      to: supervisorMoveTarget,
      reason: z.string().trim().min(1).max(500),
    }),
    z.object({
      kind: z.literal('comment'),
      taskId: z.string().trim().min(1).max(100),
      text: z.string().trim().min(1).max(4_000),
    }),
  ])).max(20).optional(),
  proposals: z.array(z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('optimize_task'),
      coordination: z.custom<TaskCoordination>(validCoordination).optional(),
      taskId: z.string().trim().min(1).max(100),
      summary: z.string().trim().min(1).max(500),
      title: z.string().trim().min(1).max(100).optional(),
      description: z.string().max(10_000).optional(),
      checklist: z.array(z.string().trim().min(1).max(MAX_CHECKLIST_TEXT)).max(MAX_CHECKLIST_ITEMS).optional(),
    }),
    z.object({
      kind: z.literal('create_task'),
      coordination: z.custom<TaskCoordination>(validCoordination).optional(),
      projectId: z.string().trim().min(1).max(100),
      summary: z.string().trim().min(1).max(500),
      title: z.string().trim().min(1).max(100),
      description: z.string().max(10_000).optional(),
      targetStatus: z.enum(['saved', 'todo']).optional(),
      urgency: z.enum(['relaxed', 'normal', 'urgent']).optional(),
      modelId: z.string().trim().refine(isValidModelId).optional(),
      checklist: z.array(z.string().trim().min(1).max(MAX_CHECKLIST_TEXT)).max(MAX_CHECKLIST_ITEMS).optional(),
    }),
  ])).max(10).optional(),
})

export const reviewFindingSchema = z.object({
  severity: z.enum(['blocker', 'major', 'minor', 'suggestion']),
  file: z.string().trim().min(1).max(500).refine((value) => !/^[\\/]|^[a-z]:|\x00/i.test(value) && !value.split(/[\\/]/).includes('..'), '问题位置必须是仓库相对路径。'),
  line: z.union([z.string().trim().max(50), z.number().transform((value) => String(value))]).refine((value) => {
    const match = /^([1-9]\d*)(?:-([1-9]\d*))?$/.exec(value)
    return Boolean(match && Number.isSafeInteger(Number(match[1])) && (!match[2] || (Number.isSafeInteger(Number(match[2])) && Number(match[2]) >= Number(match[1]))))
  }, '问题行号必须是正整数或有效的起止范围。'),
  issue: z.string().trim().min(1).max(2000),
  suggestion: z.string().trim().min(1).max(2000),
  reason: z.string().trim().min(1).max(2000),
  impact: z.string().trim().min(1).max(2000),
  verification: z.string().trim().min(1).max(2000),
})

export const codeReviewReportSchema = z.object({
  verdict: z.enum(['pass', 'changes_requested', 'needs_evidence']),
  evidenceRequests: z.array(z.string().trim().min(1).max(2000)).max(10).optional(),
  summary: z.string().trim().min(1).max(4000),
  findings: z.array(reviewFindingSchema).max(50).default([]),
  verificationNotes: z.string().trim().max(4000).optional(),
  limitations: z.string().trim().min(1).max(4000).default('本轮要求仅做静态只读审查；模型未单独提供实际覆盖限制，完整工具行为尚未经服务独立验证。'),
})

export interface PersistedSupervisor {
  config: SupervisorConfig
  threadId?: string
  effectiveModel?: string
  unreadCount: number
  messages: SupervisorMessage[]
  reviews: CodeReviewRun[]
  reviewReadyAt?: number
  reworkCounts: Record<string, number>
}

export const persistedSchema = z.object({
  config: z.object({
    enabled: z.boolean(),
    model: z.string(),
    reviewerModel: z.string(),
    autoReviewOnInReview: z.boolean(),
    maxReworkCycles: z.number().int().min(1).max(10),
    executionStartIntervalSeconds: z.number().int().min(0).max(1800).optional(),
    executionCooldownSeconds: z.number().int().min(0).max(3600).optional(),
    reviewCooldownSeconds: z.number().int().min(0).max(1800).optional(),
    promptShortcuts: z.array(promptShortcutSchema.extend({ id: z.string().uuid() })).max(MAX_SUPERVISOR_PROMPT_SHORTCUTS).default([]),
  }),
  threadId: z.string().optional(),
  effectiveModel: z.string().optional(),
  unreadCount: z.number().int().min(0),
  messages: z.array(z.any()),
  reviews: z.array(z.any()),
  reviewReadyAt: z.number().nonnegative().optional(),
  reworkCounts: z.record(z.string(), z.number().int().min(0)).default({}),
})

export const CHAT_TRANSITIONS: Record<Status, Status[]> = {
  saved: ['todo'],
  todo: ['saved'],
  in_progress: ['todo', 'in_review', 'in_acceptance'],
  in_review: ['todo', 'in_acceptance'],
  in_acceptance: [],
  done: [],
}

export const RUN_COMPLETED_TRANSITIONS: Record<Status, Status[]> = {
  saved: [],
  todo: [],
  in_progress: ['todo', 'in_review', 'in_acceptance'],
  in_review: [],
  in_acceptance: [],
  done: [],
}

export const REVIEW_COMPLETED_TRANSITIONS: Record<Status, Status[]> = {
  saved: [],
  todo: [],
  in_progress: [],
  in_review: ['todo', 'in_acceptance'],
  in_acceptance: [],
  done: [],
}

export function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim()
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  if (fenced) {
    try { return JSON.parse(fenced[1].trim()) } catch { /* 继续尝试其他提取方式 */ }
  }
  try { return JSON.parse(trimmed) } catch { /* 尝试从正文中提取最外层 JSON 对象 */ }
  let depth = 0
  let start = -1
  let inString = false
  let escaped = false
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') { inString = true; continue }
    if (ch === '{') {
      if (depth === 0) start = i
      depth++
    } else if (ch === '}') {
      depth--
      if (depth === 0 && start >= 0) {
        const candidate = trimmed.slice(start, i + 1)
        try { return JSON.parse(candidate) } catch { start = -1 }
      }
    }
  }
  return undefined
}
