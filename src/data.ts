import { validCoordination, validateCoordinationGraph, type TaskCoordination } from './task-coordination.ts'
import { validContentEvidence, type ContentEvidence } from './evidence-types.ts'

export const STATUSES = [
  { id: 'saved', label: '已保存', hint: '先收下灵感，稍后再安排', color: '#89929e' },
  { id: 'todo', label: '待办', hint: '准备就绪，随时开始', color: '#658bc7' },
  { id: 'in_progress', label: '进行中', hint: '保持专注，一步步推进', color: '#da9b39' },
  { id: 'in_review', label: '待审查', hint: '检查实现，打磨细节', color: '#9c80c6' },
  { id: 'in_acceptance', label: '待验收', hint: '最后确认，即将交付', color: '#55a4ab' },
  { id: 'done', label: '已完成', hint: '每一份努力，都有回响', color: '#459b73' },
] as const

export type Status = (typeof STATUSES)[number]['id']
export type Urgency = 'relaxed' | 'normal' | 'urgent'
export const URGENCIES: Record<Urgency, string> = { relaxed: '不紧急', normal: '普通', urgent: '紧急' }

export const MAX_IN_PROGRESS_TASKS = 3
export const NON_STACKABLE_STATUSES: ReadonlySet<Status> = new Set<Status>(['in_progress', 'in_review'])

export function isStackableStatus(status: Status): boolean {
  return !NON_STACKABLE_STATUSES.has(status)
}
export const EXECUTION_COOLDOWN_MS = 5 * 60_000
export const EXECUTION_START_INTERVAL_MS = 3 * 60_000
export const MAX_CHECKLIST_ITEMS = 30
export const MAX_CHECKLIST_TEXT = 200
export const MAX_COMMENT_TEXT = 4_000
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024
export const MAX_TASK_ATTACHMENTS = 10
export const ATTACHMENT_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.pdf', '.txt', '.md', '.log', '.csv', '.json', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.zip']
export const ACTIVITY_LABELS = {
  created: '创建任务',
  updated: '更新任务',
  status: '状态变更',
  checklist: '验收清单',
  comment: '评论',
  review: '审查意见',
  acceptance: '验收意见',
  report: '执行反馈',
} as const

export const TASK_DECISIONS = {
  review_pass: { label: '审查通过', from: 'in_review', to: 'in_acceptance', needsReason: false },
  review_reject: { label: '审查退回', from: 'in_review', to: 'todo', needsReason: true },
  acceptance_pass: { label: '验收通过', from: 'in_acceptance', to: 'done', needsReason: false },
  acceptance_reject: { label: '验收退回', from: 'in_acceptance', to: 'todo', needsReason: true },
} as const
export type TaskDecision = keyof typeof TASK_DECISIONS

export const MAX_MODEL_ID_LENGTH = 200
export const LEGACY_MODEL_LABELS: Record<string, string> = {
  coding: '代码模型（旧）',
  reasoning: '推理模型（旧）',
}

export function isValidModelId(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= MAX_MODEL_ID_LENGTH && value.trim() === value && !/[\x00-\x1f]/.test(value)
}

export function isLegacyPlaceholderModel(modelId: string): boolean {
  return Object.hasOwn(LEGACY_MODEL_LABELS, modelId)
}

export function modelLabel(modelId: string, codexModels: readonly { id: string; name: string; isDefault?: boolean }[] = []): string {
  if (modelId === 'default') {
    const defaultModel = codexModels.find((entry) => entry.isDefault)
    return defaultModel ? `默认（${defaultModel.name}）` : '跟随 Codex 默认模型'
  }
  const matched = codexModels.find((entry) => entry.id === modelId)
  if (matched) return matched.name
  if (Object.hasOwn(LEGACY_MODEL_LABELS, modelId)) return LEGACY_MODEL_LABELS[modelId]
  return modelId
}

export interface Project {
  id: string
  name: string
  path: string
  color: string
}
export interface TrashedProject extends Project {
  trashedAt: number
}
export interface ChecklistItem {
  id: string
  text: string
  checked: boolean
}
export interface TaskActivity {
  id: string
  kind: keyof typeof ACTIVITY_LABELS
  text: string
  createdAt: number
  source?: { kind: 'agent'; id: string; label: string }
  report?: {
    contentEvidence?: ContentEvidence
    summary: string
    changedFiles: string[]
    verification: { command: string; result: 'passed' | 'failed' | 'not_run'; details: string }[]
    remainingIssues: string[]
  }
}
export interface Task {
  coordination?: TaskCoordination
  version?: number
  startedAt?: number
  id: string
  title: string
  description: string
  projectId: string
  projectSnapshot?: Project
  targetBranch?: string
  modelId: string
  urgency: Urgency
  status: Status
  createdAt: number
  updatedAt: number
  checklist: ChecklistItem[]
  activity: TaskActivity[]
  attachments?: Attachment[]
}
export interface Attachment { id: string; name: string; size: number; mimeType: string; createdAt: number }
export interface TrashedTask extends Task {
  trashedAt: number
}
export interface BoardData {
  version: 1
  revision?: number
  operations?: string[]
  tasks: Task[]
  trashedTasks?: TrashedTask[]
  projects: Project[]
  trashedProjects?: TrashedProject[]
  nextNumber: number
}
export type TaskDraft = Pick<Task, 'title' | 'description' | 'projectId' | 'targetBranch' | 'modelId' | 'urgency' | 'checklist' | 'attachments'>

export function hasTaskId(board: Pick<BoardData, 'tasks' | 'trashedTasks'>, id: string): boolean {
  return board.tasks.some((task) => task.id === id) || (board.trashedTasks ?? []).some((task) => task.id === id)
}

export function isTaskProjectLocked(task: Task): boolean {
  if (task.projectSnapshot || task.startedAt !== undefined || (task.status !== 'saved' && task.status !== 'todo')) return true
  // 兼容升级前已开始又退回的任务，仅识别原流程生成的明确历史；排除带 source 的 Agent 评论伪造。
  const started = STATUSES.filter((status) => status.id !== 'saved' && status.id !== 'todo')
  return task.activity.some((event) => event.kind === 'review' || event.kind === 'acceptance' ||
    (!event.source && event.kind === 'comment' && event.text === '人工请求启动 Codex，会话输出和权限核对见执行面板；执行结束不等于人工验收。') ||
    (event.kind === 'status' || event.kind === 'created') && started.some((status) =>
      (event.text.startsWith('任务从「') || event.text.startsWith('创建任务，进入「')) && event.text.includes(`「${status.label}」`) ||
      event.text.startsWith('Agent 将任务从 ') && (event.text.includes(` ${status.id} `) || event.text.includes(` ${status.id}。`))))
}

export function taskProject(task: Task, projects: Project[], trashedProjects: Project[] = []): Project | undefined {
  return task.projectSnapshot
    ?? projects.find((project) => project.id === task.projectId)
    ?? trashedProjects.find((project) => project.id === task.projectId)
}

export function taskWithActivity(task: Task, kind: TaskActivity['kind'], text: string, now = Date.now()): Task {
  return {
    ...task,
    updatedAt: now,
    activity: [...task.activity, { id: crypto.randomUUID(), kind, text, createdAt: now }],
  }
}

export function createDemoBoard(): BoardData {
  const projects: Project[] = [
    { id: 'kanban', name: 'Kanban Web', path: '', color: '#35967c' },
    { id: 'design', name: '设计系统', path: '', color: '#9981c3' },
    { id: 'docs', name: '文档站点', path: '', color: '#c29759' },
  ]
  const rows: Array<[string, Status, string, Urgency, string, string]> = [
    [
      '探索任务模板的交互方案',
      'saved',
      'kanban',
      'relaxed',
      'reasoning',
      '整理常见开发任务的创建方式，探索通过模板快速填充任务内容的交互方案。\n\n先记录想法，待核心流程稳定后再安排。',
    ],
    [
      '梳理设计规范与组件清单',
      'saved',
      'design',
      'normal',
      'default',
      '梳理颜色、字体、间距和常用组件，形成一份便于复用的设计清单。',
    ],
    [
      '实现新建任务弹窗',
      'todo',
      'kanban',
      'urgent',
      'coding',
      '通过弹窗创建任务，支持选择模型、项目和紧急程度，填写标题及任务描述。\n\n支持保存到“已保存”，或创建到“待办”。',
    ],
    [
      '完善空状态与加载反馈',
      'todo',
      'kanban',
      'normal',
      'coding',
      '为任务列、搜索结果和项目视图补充清晰的空状态，引导用户进行下一步操作。',
    ],
    [
      '整理项目快速上手指南',
      'todo',
      'docs',
      'relaxed',
      'default',
      '记录本地启动方式、主要目录和基础操作流程，帮助新成员快速上手。',
    ],
    [
      '搭建六列任务看板',
      'in_progress',
      'kanban',
      'urgent',
      'coding',
      '完成已保存、待办、进行中、待审查、待验收、已完成六个队列。\n\n保证不同屏幕下布局清晰，支持拖动任务调整状态。',
    ],
    [
      '统一按钮与输入框样式',
      'in_progress',
      'design',
      'normal',
      'coding',
      '统一按钮、输入框与选择器的尺寸、边框和交互反馈，补充键盘聚焦状态。',
    ],
    [
      '检查任务状态流转',
      'in_review',
      'kanban',
      'normal',
      'reasoning',
      '检查拖动与详情状态选择是否一致，确认筛选和刷新后任务所在队列正确。',
    ],
    [
      '审查移动端布局',
      'in_review',
      'design',
      'relaxed',
      'default',
      '检查窄屏下工具栏、看板横向滚动以及任务弹窗的可用性。',
    ],
    [
      '验收项目筛选功能',
      'in_acceptance',
      'kanban',
      'normal',
      'default',
      '按项目切换任务视图，检查数量统计与搜索、紧急程度筛选的组合行为。',
    ],
    [
      '确认文档导航结构',
      'in_acceptance',
      'docs',
      'relaxed',
      'reasoning',
      '确认快速开始、功能说明与常见问题的导航结构。',
    ],
    [
      '完成独立 Web 入口',
      'done',
      'kanban',
      'normal',
      'coding',
      '建立独立浏览器入口，支持通过浏览器使用任务看板。',
    ],
    [
      '定义基础配色与排版',
      'done',
      'design',
      'normal',
      'default',
      '使用安静的中性色与绿色主色，建立一致的视觉层级。',
    ],
    [
      '整理任务字段定义',
      'done',
      'kanban',
      'relaxed',
      'reasoning',
      '完成前端任务、项目、模型与队列状态的 TypeScript 类型定义。',
    ],
  ]
  const now = Date.now()
  const tasks = rows.map(([title, status, projectId, urgency, modelId, description], i): Task => ({
    id: `KB-${String(i + 1).padStart(3, '0')}`,
    title,
    status,
    projectId,
    urgency,
    modelId,
    description,
    createdAt: now - (i + 1) * 3_600_000,
    updatedAt: now - (i + 1) * 300_000,
    checklist: status === 'in_review' || status === 'in_acceptance' ? [
      { id: `demo-${i}-1`, text: '实现满足任务描述中的要求', checked: true },
      { id: `demo-${i}-2`, text: '完成手动验证并记录结果', checked: false },
    ] : [],
    activity: [],
  }))
  return { version: 1, tasks, projects, nextNumber: 15 }
}

const STORAGE_KEY = 'kanban-web-board-v1'

const FORBIDDEN_PROJECT_IDS = new Set(['__proto__', 'constructor', 'prototype'])

function validProject(p: Project): boolean {
  return !!p && typeof p.id === 'string' && !!p.id && p.id.length <= 100 && !/[\x00-\x1f]/.test(p.id) &&
    !FORBIDDEN_PROJECT_IDS.has(p.id) &&
    typeof p.name === 'string' && !!p.name.trim() && p.name.length <= 40 &&
    typeof p.path === 'string' && p.path.length <= 1000 && typeof p.color === 'string' && /^#[0-9a-f]{6}$/i.test(p.color)
}

export function pickProjectFields(p: Project): Project {
  return { id: p.id, name: p.name, path: p.path, color: p.color }
}

export function validateBoard(value: unknown): BoardData {
  const data = value as BoardData
  if (!data || data.version !== 1 || !Array.isArray(data.projects) || !Array.isArray(data.tasks) ||
    !Number.isSafeInteger(data.nextNumber) || data.nextNumber < 1 ||
    (data.revision !== undefined && (!Number.isSafeInteger(data.revision) || data.revision < 0))) throw new Error('invalid board')
  if (data.operations !== undefined && (!Array.isArray(data.operations) || data.operations.length > 100 ||
    data.operations.some((id) => typeof id !== 'string' || !/^[\da-f-]{36}$/i.test(id)))) throw new Error('invalid operations')
  const activeProjects = new Set<string>()
  const allProjects = new Set<string>()
  const projects: Project[] = []
  for (const p of data.projects) {
    if (!validProject(p) || allProjects.has(p.id)) throw new Error('invalid project')
    activeProjects.add(p.id)
    allProjects.add(p.id)
    projects.push(pickProjectFields(p))
  }
  if (data.trashedProjects !== undefined && !Array.isArray(data.trashedProjects)) throw new Error('invalid trashed projects')
  const trashedProjects = data.trashedProjects === undefined
    ? undefined
    : data.trashedProjects.map((p): TrashedProject => {
      if (!validProject(p) || allProjects.has(p.id) || !Number.isFinite(p.trashedAt) || !Number.isFinite(new Date(p.trashedAt).getTime())) {
        throw new Error('invalid trashed project')
      }
      allProjects.add(p.id)
      return { ...pickProjectFields(p), trashedAt: p.trashedAt }
    })
  if (data.trashedTasks !== undefined && !Array.isArray(data.trashedTasks)) throw new Error('invalid trashed tasks')
  const ids = new Set<string>()
  const attachmentIds = new Set<string>()
  const validateTaskEntry = <T extends Task>(t: T, allowedProjects: Set<string>): T => {
    if (!t || typeof t.id !== 'string' || !t.id || ids.has(t.id) ||
      typeof t.title !== 'string' || !t.title.trim() || t.title.length > 100 ||
      typeof t.description !== 'string' || t.description.length > 10_000 || !allowedProjects.has(t.projectId) ||
      !isValidModelId(t.modelId) || !Object.hasOwn(URGENCIES, t.urgency) ||
      !STATUSES.some((s) => s.id === t.status) || !Number.isFinite(t.createdAt) || !Number.isFinite(t.updatedAt) ||
      !Number.isFinite(new Date(t.createdAt).getTime()) || !Number.isFinite(new Date(t.updatedAt).getTime()) ||
      (t.startedAt !== undefined && (!Number.isFinite(t.startedAt) || t.startedAt <= 0 || !Number.isFinite(new Date(t.startedAt).getTime()))) ||
      (t.version !== undefined && (!Number.isSafeInteger(t.version) || t.version < 1))) throw new Error('invalid task')
    if (t.coordination !== undefined && !validCoordination(t.coordination)) throw new Error('invalid task coordination')
    if (t.projectSnapshot !== undefined && (!validProject(t.projectSnapshot) || t.projectSnapshot.id !== t.projectId)) throw new Error('invalid task project')
    if (t.targetBranch !== undefined && (typeof t.targetBranch !== 'string' || !t.targetBranch || t.targetBranch.length > 1000 || /[\x00-\x20\x7f]/.test(t.targetBranch))) throw new Error('invalid target branch')
    const checklist = t.checklist === undefined ? [] : t.checklist
    const attachments = t.attachments ?? []
    if (!Array.isArray(attachments) || attachments.length > MAX_TASK_ATTACHMENTS) throw new Error('invalid attachments')
    for (const file of attachments) {
      if (!file || typeof file.id !== 'string' || !/^[a-f0-9-]{36}$/i.test(file.id) || attachmentIds.has(file.id) ||
        typeof file.name !== 'string' || !file.name || file.name.length > 200 || /[\\/\x00-\x1f]/.test(file.name) ||
        !Number.isSafeInteger(file.size) || file.size < 0 || file.size > MAX_ATTACHMENT_BYTES || typeof file.mimeType !== 'string' || !Number.isFinite(file.createdAt)) throw new Error('invalid attachment')
      attachmentIds.add(file.id)
    }
    const activity = t.activity === undefined ? [] : t.activity
    if (!Array.isArray(checklist) || checklist.length > MAX_CHECKLIST_ITEMS || !Array.isArray(activity)) throw new Error('invalid task details')
    const itemIds = new Set<string>()
    for (const item of checklist) {
      if (!item || typeof item.id !== 'string' || !item.id || itemIds.has(item.id) ||
        typeof item.text !== 'string' || !item.text.trim() || item.text.length > MAX_CHECKLIST_TEXT ||
        typeof item.checked !== 'boolean') throw new Error('invalid checklist')
      itemIds.add(item.id)
    }
    const eventIds = new Set<string>()
    for (const event of activity) {
      if (!event || typeof event.id !== 'string' || !event.id || eventIds.has(event.id) ||
        !Object.hasOwn(ACTIVITY_LABELS, event.kind) || typeof event.text !== 'string' || !event.text.trim() ||
        !Number.isFinite(event.createdAt) || !Number.isFinite(new Date(event.createdAt).getTime())) throw new Error('invalid activity')
      if (event.source && (event.source.kind !== 'agent' || typeof event.source.id !== 'string' || typeof event.source.label !== 'string')) throw new Error('invalid source')
      if (event.report) {
        const report = event.report
        if (report.contentEvidence !== undefined && !validContentEvidence(report.contentEvidence)) throw new Error('invalid content evidence')
        if (typeof report.summary !== 'string' || !Array.isArray(report.changedFiles) || report.changedFiles.some((file) => typeof file !== 'string') ||
          !Array.isArray(report.remainingIssues) || report.remainingIssues.some((issue) => typeof issue !== 'string') || !Array.isArray(report.verification) ||
          report.verification.some((item) => !item || typeof item.command !== 'string' || !['passed', 'failed', 'not_run'].includes(item.result) || typeof item.details !== 'string')) throw new Error('invalid report')
      }
      eventIds.add(event.id)
    }
    ids.add(t.id)
    return { ...t, checklist, activity, attachments }
  }
  const tasks = data.tasks.map((t) => validateTaskEntry(t, activeProjects))
  const trashedTasks = data.trashedTasks === undefined
    ? undefined
    : data.trashedTasks.map((t) => {
      if (!t || !Number.isFinite(t.trashedAt) || !Number.isFinite(new Date(t.trashedAt).getTime())) throw new Error('invalid trashed task')
      return validateTaskEntry(t, allProjects)
    })
  const result: BoardData = { ...data, projects, tasks }
  validateCoordinationGraph([...tasks, ...(trashedTasks ?? [])])
  if (trashedTasks !== undefined) result.trashedTasks = trashedTasks
  if (trashedProjects !== undefined) result.trashedProjects = trashedProjects
  return result
}

// 数据集中保存，读取时校验引用与状态，避免损坏数据使页面无法打开。
export function loadBoard(): { data: BoardData; error?: string } {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return { data: createDemoBoard() }
    return { data: validateBoard(JSON.parse(raw)) }

  } catch {
    return {
      data: createDemoBoard(),
      error:
        '本地数据未能读取，当前显示临时示例。为避免覆盖，请先备份浏览器中的 kanban-web-board-v1 数据并刷新页面。',
    }
  }
}

export function saveBoard(data: BoardData): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(data))
}
