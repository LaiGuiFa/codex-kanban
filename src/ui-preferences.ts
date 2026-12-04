import {
  CODEX_PERMISSIONS,
  type CodexApproval,
  type CodexModel,
  type CodexPermission,
} from './codex-types.ts'
import { isLegacyPlaceholderModel, isValidModelId, URGENCIES, type Urgency } from './data.ts'
import type { GitMode } from './git-types.ts'

export const UI_PREFERENCES_STORAGE_KEY = 'kanban-web-ui-prefs-v1'

export type Section = 'tasks' | 'trash'
export type BoardViewMode = 'board' | 'list'
export type BoardSortMode = 'created' | 'updated' | 'urgency'
export type DetailTab = 'overview' | 'codex' | 'review' | 'discussion'
export type DiscussionFilter = 'all' | 'comment' | 'status'

export interface RememberedCodexConfig {
  model: string
  reasoningEffort: string
  permission: CodexPermission
  approval: CodexApproval
  includeComments: boolean
  includeTextAttachments: boolean
  lastTaskId?: string
}

export interface UiPreferences {
  section: Section
  projectId: string
  sidebarCollapsed: boolean
  view: BoardViewMode
  urgency: 'all' | Urgency
  query: string
  sort: BoardSortMode
  detailId: string | null
  detailTab: DetailTab
  detailSplit: boolean
  detailRatio: number
  trashQuery: string
  trashProject: string
  trashCollapsedGroups: string[]
  discussionFilter: DiscussionFilter
  gitDiffMode: GitMode
  gitDiffTaskOnly: boolean
  supervisorOpen: boolean
  supervisorShowSettings: boolean
  supervisorProjectId: string
  supervisorTaskId: string
  codexConfig?: RememberedCodexConfig
  taskFormModelId?: string
}

const DEFAULT_UI_PREFERENCES: UiPreferences = {
  section: 'tasks',
  projectId: 'all',
  sidebarCollapsed: false,
  view: 'board',
  urgency: 'all',
  query: '',
  sort: 'created',
  detailId: null,
  detailTab: 'overview',
  detailSplit: false,
  detailRatio: 55,
  trashQuery: '',
  trashProject: 'all',
  trashCollapsedGroups: [],
  discussionFilter: 'all',
  gitDiffMode: 'unstaged',
  gitDiffTaskOnly: true,
  supervisorOpen: false,
  supervisorShowSettings: false,
  supervisorProjectId: '',
  supervisorTaskId: '',
}

const FORBIDDEN_IDS = new Set(['__proto__', 'constructor', 'prototype'])
const VALID_DETAIL_TABS = new Set<DetailTab>(['overview', 'codex', 'review', 'discussion'])
const VALID_DISCUSSION_FILTERS = new Set<DiscussionFilter>(['all', 'comment', 'status'])
const VALID_GIT_MODES = new Set<GitMode>(['unstaged', 'staged', 'untracked'])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSafeId(value: unknown, maxLength = 100): value is string {
  return typeof value === 'string'
    && value.length >= 1
    && value.length <= maxLength
    && !/[\x00-\x1f]/.test(value)
    && !FORBIDDEN_IDS.has(value)
}

function sanitizeQuery(value: unknown): string {
  return typeof value === 'string' ? value.slice(0, 200) : ''
}

function sanitizeReasoningEffort(value: unknown): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 100 || /[\x00-\x1f]/.test(trimmed)) return ''
  return trimmed
}

function sanitizeCodexConfig(value: unknown): RememberedCodexConfig | undefined {
  if (!isPlainRecord(value)) return undefined
  const rawModel = value.model
  const model: string = typeof rawModel === 'string' && isValidModelId(rawModel) && !isLegacyPlaceholderModel(rawModel) ? rawModel : 'default'
  const permission: CodexPermission = typeof value.permission === 'string' && Object.hasOwn(CODEX_PERMISSIONS, value.permission)
    ? value.permission as CodexPermission
    : 'read-only'
  const approval: CodexApproval = value.approval === 'on-request' ? 'on-request' : 'never'
  return {
    model,
    reasoningEffort: sanitizeReasoningEffort(value.reasoningEffort),
    permission,
    approval,
    includeComments: value.includeComments === true,
    includeTextAttachments: value.includeTextAttachments === true,
    ...(isSafeId(value.lastTaskId) ? { lastTaskId: value.lastTaskId } : {}),
  }
}

export function sanitizeUiPreferences(raw: unknown): UiPreferences {
  if (!isPlainRecord(raw)) return { ...DEFAULT_UI_PREFERENCES, trashCollapsedGroups: [] }

  const section: Section = raw.section === 'trash' ? 'trash' : 'tasks'
  const projectId = isSafeId(raw.projectId) ? raw.projectId : 'all'
  const sidebarCollapsed = raw.sidebarCollapsed === true
  const view: BoardViewMode = raw.view === 'list' ? 'list' : 'board'
  const urgency: 'all' | Urgency = typeof raw.urgency === 'string' && Object.hasOwn(URGENCIES, raw.urgency)
    ? raw.urgency as Urgency
    : 'all'
  const query = sanitizeQuery(raw.query)
  const sort: BoardSortMode = raw.sort === 'updated' || raw.sort === 'urgency' ? raw.sort : 'created'
  const detailId = isSafeId(raw.detailId) ? raw.detailId : null
  const detailTab: DetailTab = typeof raw.detailTab === 'string' && VALID_DETAIL_TABS.has(raw.detailTab as DetailTab)
    ? raw.detailTab as DetailTab
    : 'overview'
  const trashQuery = sanitizeQuery(raw.trashQuery)
  const trashProject = isSafeId(raw.trashProject) ? raw.trashProject : 'all'
  const trashCollapsedGroups = Array.isArray(raw.trashCollapsedGroups)
    ? [...new Set(raw.trashCollapsedGroups.filter((id): id is string => isSafeId(id)))].slice(0, 200)
    : []
  const discussionFilter: DiscussionFilter = typeof raw.discussionFilter === 'string' && VALID_DISCUSSION_FILTERS.has(raw.discussionFilter as DiscussionFilter)
    ? raw.discussionFilter as DiscussionFilter
    : 'all'
  const gitDiffMode: GitMode = typeof raw.gitDiffMode === 'string' && VALID_GIT_MODES.has(raw.gitDiffMode as GitMode)
    ? raw.gitDiffMode as GitMode
    : 'unstaged'
  const gitDiffTaskOnly = typeof raw.gitDiffTaskOnly === 'boolean' ? raw.gitDiffTaskOnly : true
  const supervisorOpen = raw.supervisorOpen === true
  const supervisorShowSettings = raw.supervisorShowSettings === true
  const supervisorProjectId = isSafeId(raw.supervisorProjectId) ? raw.supervisorProjectId : ''
  const supervisorTaskId = isSafeId(raw.supervisorTaskId) ? raw.supervisorTaskId : ''
  const codexConfig = sanitizeCodexConfig(raw.codexConfig)
  const rawTaskModel = raw.taskFormModelId
  const taskFormModelId: string | undefined = typeof rawTaskModel === 'string' && isValidModelId(rawTaskModel) && !isLegacyPlaceholderModel(rawTaskModel)
    ? rawTaskModel
    : undefined

  return {
    section,
    projectId,
    sidebarCollapsed,
    view,
    urgency,
    query,
    sort,
    detailId,
    detailTab,
    detailSplit: raw.detailSplit === true,
    detailRatio: typeof raw.detailRatio === 'number' && Number.isFinite(raw.detailRatio) && raw.detailRatio >= 35 && raw.detailRatio <= 65 ? raw.detailRatio : 55,
    trashQuery,
    trashProject,
    trashCollapsedGroups,
    discussionFilter,
    gitDiffMode,
    gitDiffTaskOnly,
    supervisorOpen,
    supervisorShowSettings,
    supervisorProjectId,
    supervisorTaskId,
    ...(codexConfig ? { codexConfig } : {}),
    ...(taskFormModelId ? { taskFormModelId } : {}),
  }
}

export function loadUiPreferences(): UiPreferences {
  try {
    const raw = localStorage.getItem(UI_PREFERENCES_STORAGE_KEY)
    if (!raw) return { ...DEFAULT_UI_PREFERENCES, trashCollapsedGroups: [] }
    return sanitizeUiPreferences(JSON.parse(raw))
  } catch {
    return { ...DEFAULT_UI_PREFERENCES, trashCollapsedGroups: [] }
  }
}

export function saveUiPreferences(patch: Partial<UiPreferences>): UiPreferences {
  const current = loadUiPreferences()
  const next = sanitizeUiPreferences({ ...current, ...patch })
  try {
    localStorage.setItem(UI_PREFERENCES_STORAGE_KEY, JSON.stringify(next))
  } catch {
    // 浏览器禁用或配额满时静默忽略，不影响页面交互。
  }
  return next
}

export function clearUiPreferences(): void {
  try {
    localStorage.removeItem(UI_PREFERENCES_STORAGE_KEY)
  } catch {
    // 忽略存储异常。
  }
}

export function resolveAvailableModel(
  candidateModel: string | undefined,
  models: readonly CodexModel[],
): { model: string; missingModel?: string } {
  if (!candidateModel || candidateModel === 'default' || isLegacyPlaceholderModel(candidateModel)) {
    return { model: 'default' }
  }
  if (models.some((entry) => entry.id === candidateModel)) {
    return { model: candidateModel }
  }
  return { model: 'default', missingModel: candidateModel }
}

export function resolveAvailableReasoningEffort(
  candidateEffort: string | undefined,
  modelId: string,
  models: readonly CodexModel[],
): string {
  if (!candidateEffort) return ''
  const selectedModel = models.find((entry) => (modelId === 'default' ? entry.isDefault : entry.id === modelId))
  const supported = selectedModel?.supportedReasoningEfforts ?? []
  return supported.some((option: { reasoningEffort: string }) => option.reasoningEffort === candidateEffort) ? candidateEffort : ''
}

export function isProjectAvailable(projectId: string, projects: readonly { id: string }[]): boolean {
  return projectId === 'all' || projects.some((project) => project.id === projectId)
}

export function isSupervisorTaskAvailable(
  taskId: string,
  projectId: string,
  tasks: readonly { id: string; projectId: string; status: string }[],
): boolean {
  if (!taskId) return true
  return tasks.some((task) => task.id === taskId && task.status !== 'done' && (!projectId || task.projectId === projectId))
}
