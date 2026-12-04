import { useCallback, useEffect, useRef, useState } from 'react'
import {
  hasTaskId,
  loadBoard,
  MAX_COMMENT_TEXT,
  STATUSES,
  TASK_DECISIONS,
  taskWithActivity,
  type BoardData,
  type Status,
  type Task,
  type TaskDecision,
  type TaskDraft,
} from '../data'
import { boardRequest, BoardRequestError, restartService, serviceRequest, taskActionRequest, type PairingKeyStatus } from '../api'
import { usePageVisible } from './usePageVisible'
import { isSseLive, onServerEvent, setServerEventsEnabled } from '../sse'
import type { CodexModel, CodexQueueSnapshot } from '../codex-types'
import type { SupervisorState } from '../supervisor-types'
import type { TaskCoordination } from '../task-coordination'
import { closeDesktopNotifications } from '../desktop-notifications'

export interface ToastMessage {
  text: string
  error?: boolean
  action?: { label: string; onClick: () => void }
}

export function useBoardWorkspace(options: {
  browserSettingsOpen: boolean
  supervisorOpen: boolean
  onClearDetailAndForm: (taskId: string) => void
  onProjectTrashed?: (projectId: string) => void
  onCloseFormAndSelectProject: (taskProjectId: string) => void
  onOpenDecision: (taskId: string, kind: TaskDecision) => void
  onClearDecision: () => void
}) {
  const {
    browserSettingsOpen,
    supervisorOpen,
    onClearDetailAndForm,
    onProjectTrashed,
    onCloseFormAndSelectProject,
    onOpenDecision,
    onClearDecision,
  } = options

  const pageVisible = usePageVisible()
  const [initial] = useState(loadBoard)
  const [data, setData] = useState<BoardData>(() => ({ ...initial.data, tasks: [], nextNumber: 1 }))
  const dataRef = useRef(data)
  dataRef.current = data
  const [connected, setConnected] = useState(false)
  const [authenticationRevoked, setAuthenticationRevoked] = useState(false)
  const [boardLoaded, setBoardLoaded] = useState(false)
  const [sseLive, setSseLive] = useState(() => isSseLive())
  const [serviceError, setServiceError] = useState('正在连接本地台账…')
  const [hasLegacyData] = useState(() => {
    try { return localStorage.getItem('kanban-web-board-v1') !== null } catch { return false }
  })
  const writing = useRef(false)
  const uncertainWrite = useRef(false)
  const [saving, setSaving] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const [supervisorState, setSupervisorState] = useState<SupervisorState | null>(null)
  const [queueStatus, setQueueStatus] = useState<CodexQueueSnapshot | null>(null)
  const [nowTick, setNowTick] = useState(() => Date.now())
  const [codexModels, setCodexModels] = useState<CodexModel[]>([])
  const [modelsLoaded, setModelsLoaded] = useState(false)
  const [modelsLoading, setModelsLoading] = useState(false)
  const [modelsError, setModelsError] = useState('')
  const [pairingPrompt, setPairingPrompt] = useState<{ status: PairingKeyStatus; dismissed: boolean } | null>(null)
  const pairingModalOpen = Boolean(pairingPrompt && !pairingPrompt.dismissed && !browserSettingsOpen)
  const pairingOpenRef = useRef(false)
  pairingOpenRef.current = pairingModalOpen
  const syncNowRef = useRef<() => Promise<void>>(async () => {})
  const [toast, setToast] = useState<ToastMessage | null>(null)
  const authGeneration = useRef(0)
  const clearPrivateData = useCallback(() => {
    authGeneration.current++
    closeDesktopNotifications()
    setAuthenticationRevoked(true)
    setConnected(false)
    setBoardLoaded(false)
    const cleared = { ...dataRef.current, tasks: [], projects: [], trashedTasks: [], trashedProjects: [] }
    dataRef.current = cleared
    setData(cleared)
    setModelsLoading(false)
    setSupervisorState(null); setQueueStatus(null); setCodexModels([]); setModelsLoaded(false)
  }, [])

  useEffect(() => {
    return onServerEvent('status', ({ live }) => setSseLive(live))
  }, [])

  useEffect(() => {
    setServerEventsEnabled(connected)
    return () => setServerEventsEnabled(false)
  }, [connected])

  useEffect(() => {
    if (!pageVisible) return
    let active = true
    const sync = async (force = false) => {
      if (writing.current) return
      if (!force && pairingOpenRef.current) return
      const generation = authGeneration.current
      try {
        const next = await boardRequest()
        if (active && generation === authGeneration.current && !writing.current) {
          setData((current) => (next.revision ?? 0) >= (current.revision ?? -1) ? next : current)
          setBoardLoaded(true)
          setConnected(!uncertainWrite.current)
          setAuthenticationRevoked(false)
          setPairingPrompt(null)
          if (!uncertainWrite.current) setServiceError('')
        }
      } catch (error) {
        if (!active || generation !== authGeneration.current) return
        setConnected(false)
        if (error instanceof BoardRequestError && error.status === 401) {
          clearPrivateData()
          const nextStatus: PairingKeyStatus = error.keyStatus ?? (error.code === 'pairing_used' ? 'used' : error.code === 'pairing_invalidated' ? 'invalidated' : 'available')
          setPairingPrompt((current) => ({ status: nextStatus, dismissed: current?.dismissed ?? false }))
          setServiceError(error.message)
        } else {
          setServiceError(error instanceof Error ? error.message : '无法连接本地服务，修改暂停。')
        }
      }
    }
    syncNowRef.current = () => sync(true)
    void sync(true)
    const unsubscribeBoard = onServerEvent('board', ({ revision }) => {
      if (revision > (dataRef.current.revision ?? -1)) void sync(false)
    })
    const timer = setInterval(() => { void sync(false) }, sseLive ? 15_000 : 3_000)
    return () => { active = false; unsubscribeBoard(); clearInterval(timer) }
  }, [sseLive, pageVisible])

  const loadCodexModels = useCallback(async (opts: { projectId?: string; refresh?: boolean } = {}) => {
    const generation = authGeneration.current
    setModelsLoading(true)
    if (opts.refresh) setModelsError('')
    try {
      const params = new URLSearchParams()
      if (opts.projectId) params.set('projectId', opts.projectId)
      if (opts.refresh) params.set('refresh', '1')
      const suffix = params.toString()
      const value = await serviceRequest(`/api/codex/models${suffix ? `?${suffix}` : ''}`) as { models: CodexModel[] }
      if (generation !== authGeneration.current) return
      setCodexModels(value.models)
      setModelsLoaded(true)
      setModelsError('')
    } catch (error) {
      if (generation !== authGeneration.current) return
      setModelsError(error instanceof Error ? error.message : '无法读取本机 Codex 模型列表。')
    } finally {
      if (generation === authGeneration.current) setModelsLoading(false)
    }
  }, [])

  const refreshSupervisor = useCallback(async () => {
    const generation = authGeneration.current
    try {
      const next = await serviceRequest('/api/supervisor') as SupervisorState
      if (generation === authGeneration.current) setSupervisorState(next)
    } catch { /* 静默跳过背景轮询错误，避免打断看板操作。 */ }
  }, [])

  useEffect(() => {
    if (!connected) return
    void loadCodexModels()
  }, [connected, loadCodexModels])

  useEffect(() => {
    if (!connected || !pageVisible) return
    let active = true
    const syncSupervisor = () => {
      const generation = authGeneration.current
      void serviceRequest('/api/supervisor')
        .then((next) => { if (active && generation === authGeneration.current) setSupervisorState(next as SupervisorState) })
        .catch(() => {})
    }
    syncSupervisor()
    const unsubscribe = onServerEvent('supervisor', () => syncSupervisor())
    const intervalMs = sseLive ? 20_000 : (supervisorOpen || supervisorState?.busy ? 2_500 : 5_000)
    const timer = setInterval(syncSupervisor, intervalMs)
    return () => { active = false; unsubscribe(); clearInterval(timer) }
  }, [connected, sseLive, supervisorOpen, supervisorState?.busy, pageVisible])

  useEffect(() => {
    if (!connected || !pageVisible) return
    let active = true
    const syncQueue = () => {
      const generation = authGeneration.current
      void serviceRequest('/api/codex/queue')
        .then((next) => { if (active && generation === authGeneration.current) setQueueStatus(next as CodexQueueSnapshot) })
        .catch(() => {})
    }
    syncQueue()
    const unsubscribe = onServerEvent('codex', () => syncQueue())
    const timer = setInterval(syncQueue, sseLive ? 15_000 : 3_000)
    return () => { active = false; unsubscribe(); clearInterval(timer) }
  }, [connected, sseLive, pageVisible])

  useEffect(() => {
    if (!pageVisible || !queueStatus || (queueStatus.coolingSlots.length === 0 && !queueStatus.queuedRuns.some((entry) => entry.earliestStartAt))) return
    const timer = setInterval(() => setNowTick(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [queueStatus, pageVisible])

  useEffect(() => {
    if (!toast || toast.error) return
    const timer = setTimeout(() => setToast(null), toast.action ? 7_000 : 3_500)
    return () => clearTimeout(timer)
  }, [toast])

  const restart = async () => {
    if (!connected || saving || writing.current) return
    writing.current = true; setSaving(true); setRestarting(true)
    try { await restartService(); location.reload() }
    catch (error) { setToast({ text: error instanceof Error ? error.message : '重启失败，请查看服务终端。', error: true }) }
    finally { writing.current = false; setSaving(false); setRestarting(false) }
  }

  const runMutation = async (
    execute: (operationId: string) => Promise<BoardData>,
    message: string | ((saved: BoardData) => string),
    toastAction?: { label: string; onClick: () => void },
  ): Promise<boolean> => {
    if (!connected || writing.current) {
      setToast({ text: writing.current ? '正在保存，请稍候。' : '本地服务未连接，修改尚未保存。', error: true })
      return false
    }
    writing.current = true
    setSaving(true)
    const generation = authGeneration.current
    const operationId = crypto.randomUUID()
    const resolveMessage = (saved: BoardData) => (typeof message === 'function' ? message(saved) : message)
    try {
      const saved = await execute(operationId)
      if (generation !== authGeneration.current) return false
      dataRef.current = saved
      setData(saved)
      setToast({ text: resolveMessage(saved), action: toastAction })
      return true
    } catch (error) {
      if (generation !== authGeneration.current) return false
      try {
        const current = await boardRequest()
        if (generation !== authGeneration.current) return false
        dataRef.current = current
        setData(current)
        if (current.operations?.includes(operationId)) {
          setToast({ text: resolveMessage(current), action: toastAction })
          return true
        }
      } catch { /* 回执未知时保留草稿，暂停写入，防止重复建卡或追加评论。 */ }
      if (!(error instanceof BoardRequestError) || error.status >= 500) {
        uncertainWrite.current = true
        setConnected(false)
        const uncertainMessage = '保存结果未确认。请刷新页面核对最新台账后再操作，避免重复提交。'
        setServiceError(uncertainMessage)
        setToast({ text: uncertainMessage, error: true })
      } else setToast({ text: error.message, error: true })
      return false
    } finally {
      writing.current = false
      setSaving(false)
    }
  }

  const commit = (
    next: BoardData,
    message: string,
    importing = false,
    toastAction?: { label: string; onClick: () => void },
  ): Promise<boolean> => runMutation(
    (operationId) => boardRequest(importing ? '/api/import' : '/api/board', { expectedRevision: dataRef.current.revision ?? 0, board: next, operationId }),
    message,
    toastAction,
  )

  const requestDecision = (task: Task, kind: TaskDecision) => {
    const action = TASK_DECISIONS[kind]
    if (task.status !== action.from) {
      setToast({ text: `请先将任务移至「${STATUSES.find((s) => s.id === action.from)!.label}」再${action.label}。`, error: true })
      return
    }
    onOpenDecision(task.id, kind)
  }

  const moveTask = async (id: string, status: Status) => {
    const current = dataRef.current
    const task = current.tasks.find((t) => t.id === id)
    if (!task || task.status === status) return
    if (status === 'done') { requestDecision(task, 'acceptance_pass'); return }
    if (status === 'in_acceptance') { requestDecision(task, 'review_pass'); return }
    if (status === 'todo' && task.status === 'in_review') { requestDecision(task, 'review_reject'); return }
    if (status === 'todo' && task.status === 'in_acceptance') { requestDecision(task, 'acceptance_reject'); return }
    if (task.status === 'in_review' || task.status === 'in_acceptance') {
      setToast({ text: '待审查和待验收的任务，请通过「通过」或「退回修改（回待办排队）」操作流转。', error: true })
      return
    }
    const toLabel = STATUSES.find((s) => s.id === status)!.label
    if (await runMutation(
      (operationId) => taskActionRequest(`/api/tasks/${encodeURIComponent(id)}/transition`, {
        mode: 'move',
        expectedVersion: task.version ?? 1,
        operationId,
        to: status,
      }),
      `已移至「${toLabel}」`,
    )) onClearDecision()
  }

  const decideTask = async (id: string, kind: TaskDecision, note: string, allowIncomplete: boolean): Promise<boolean> => {
    const current = dataRef.current
    const task = current.tasks.find((t) => t.id === id)
    const action = TASK_DECISIONS[kind]
    if (!task || task.status !== action.from) {
      setToast({ text: '任务状态已变化，请重新打开详情后操作。', error: true })
      return false
    }
    if ((action.needsReason && !note.trim()) || note.length > MAX_COMMENT_TEXT) {
      setToast({ text: '请填写有效的操作意见；退回原因不能为空。', error: true })
      return false
    }
    const unchecked = task.checklist.filter((item) => !item.checked).length
    if (kind === 'acceptance_pass' && unchecked > 0 && !allowIncomplete) {
      setToast({ text: '验收清单尚未全部完成，请先核对并确认。', error: true })
      return false
    }
    const target = STATUSES.find((s) => s.id === action.to)!.label
    const ok = await runMutation(
      (operationId) => taskActionRequest(`/api/tasks/${encodeURIComponent(id)}/transition`, {
        mode: 'decision',
        expectedVersion: task.version ?? 1,
        operationId,
        decision: kind,
        note: note.trim(),
        allowIncomplete,
      }),
      `${action.label}，已移至「${target}」`,
    )
    if (!ok) return false
    onClearDecision()
    return true
  }

  const toggleChecklist = (id: string, itemId: string) => {
    const current = dataRef.current
    const task = current.tasks.find((t) => t.id === id)
    const item = task?.checklist.find((entry) => entry.id === itemId)
    if (!task || !item) return
    void runMutation(
      (operationId) => taskActionRequest(
        `/api/tasks/${encodeURIComponent(id)}/checklist/${encodeURIComponent(itemId)}/toggle`,
        { expectedVersion: task.version ?? 1, operationId },
      ),
      '验收清单已保存',
    )
  }

  const addComment = async (id: string, body: string): Promise<boolean> => {
    const current = dataRef.current
    const task = current.tasks.find((t) => t.id === id)
    if (!task || !body.trim() || body.length > MAX_COMMENT_TEXT) return false
    return runMutation(
      (operationId) => taskActionRequest(
        `/api/tasks/${encodeURIComponent(id)}/comments`,
        { expectedVersion: task.version ?? 1, operationId, text: body.trim() },
      ),
      '评论已保存',
    )
  }

  const saveCoordination = (id: string, coordination: TaskCoordination, expectedVersion: number): Promise<boolean> => runMutation(
    (operationId) => taskActionRequest(`/api/tasks/${encodeURIComponent(id)}/coordination`, { expectedVersion, operationId, coordination }),
    '交接信息已保存，相关任务将复用最新决定',
  )

  const saveTask = async (editingTask: Task | undefined, draft: TaskDraft, status: Status) => {
    const current = dataRef.current
    if (!current.projects.some((p) => p.id === draft.projectId)) return false
    const now = Date.now()
    if (editingTask) {
      if (current.tasks.find((t) => t.id === editingTask.id)?.version !== editingTask.version) {
        setToast({ text: '任务在编辑期间已更新，请保留输入并重新打开最新任务后修改。', error: true })
        return false
      }
      const next = {
        ...current,
        tasks: current.tasks.map((t) => (t.id === editingTask.id
          ? taskWithActivity({ ...t, ...draft }, 'updated', '保存了任务内容与验收清单。', now) : t)),
      }
      return commit(next, '任务修改已保存')
    }
    let number = current.nextNumber
    while (hasTaskId(current, `KB-${String(number).padStart(3, '0')}`)) number++
    const task = taskWithActivity({
      ...draft,
      id: `KB-${String(number).padStart(3, '0')}`,
      status,
      createdAt: now,
      updatedAt: now,
      activity: [],
    }, 'created', `创建任务，进入「${STATUSES.find((s) => s.id === status)!.label}」。`, now)
    const ok = await commit(
      { ...current, tasks: [task, ...current.tasks], nextNumber: number + 1 },
      status === 'saved' ? '任务已保存，稍后再安排' : '任务已创建',
    )
    if (ok) onCloseFormAndSelectProject(task.projectId)
    return ok
  }

  const restoreTask = async (id: string): Promise<boolean> => {
    const current = dataRef.current
    const target = (current.trashedTasks ?? []).find((t) => t.id === id)
    if (!target) {
      setToast({ text: '该任务已不在垃圾箱中。', error: true })
      return false
    }
    const trashedProject = (current.trashedProjects ?? []).find((p) => p.id === target.projectId)
    return runMutation(
      (operationId) => taskActionRequest(`/api/tasks/${encodeURIComponent(id)}/restore`, { operationId }),
      (saved) => {
        const restored = saved.tasks.find((t) => t.id === id)
        const restoredStatus: Status = restored?.status ?? target.status
        const statusLabel = STATUSES.find((s) => s.id === restoredStatus)?.label ?? restoredStatus
        const fellBack = target.status === 'in_progress' && restoredStatus === 'todo'
        const projectSuffix = trashedProject ? `，所属项目「${trashedProject.name}」已一并还原` : ''
        return fellBack
          ? `已还原 ${target.id} 至「${statusLabel}」（进行中并发已满${projectSuffix}）`
          : `已还原 ${target.id} 至「${statusLabel}」${projectSuffix ? `（${projectSuffix.slice(1)}）` : ''}`
      },
    )
  }

  const restoreProject = async (
    id: string,
    opts: { restoreTasks?: boolean; taskIds?: string[] } = {},
  ): Promise<boolean> => {
    const current = dataRef.current
    const target = (current.trashedProjects ?? []).find((p) => p.id === id)
    if (!target) {
      setToast({ text: '该项目已不在垃圾箱中。', error: true })
      return false
    }
    const beforeTaskIds = new Set(current.tasks.map((t) => t.id))
    const payload: Record<string, unknown> = {
      restoreTasks: opts.restoreTasks ?? true,
      ...(opts.taskIds ? { taskIds: opts.taskIds } : {}),
    }
    return runMutation(
      (operationId) => taskActionRequest(`/api/projects/${encodeURIComponent(id)}/restore`, { ...payload, operationId }),
      (saved) => {
        const restoredCount = saved.tasks.filter((t) => t.projectId === id && !beforeTaskIds.has(t.id)).length
        return restoredCount > 0
          ? `已还原项目「${target.name}」及 ${restoredCount} 项任务`
          : `已还原项目「${target.name}」`
      },
    )
  }

  const trashProject = async (id: string): Promise<boolean> => {
    const current = dataRef.current
    const project = current.projects.find((p) => p.id === id)
    if (!project) return false
    const movedTaskIds = current.tasks.filter((t) => t.projectId === id).map((t) => t.id)
    const ok = await runMutation(
      (operationId) => taskActionRequest(`/api/projects/${encodeURIComponent(id)}/trash`, { operationId }),
      movedTaskIds.length > 0
        ? `已将项目「${project.name}」及 ${movedTaskIds.length} 项任务移入垃圾箱`
        : `已将项目「${project.name}」移入垃圾箱`,
      { label: '撤销', onClick: () => { void restoreProject(id, { taskIds: movedTaskIds }) } },
    )
    if (ok) onProjectTrashed?.(id)
    return ok
  }

  const purgeProject = async (id: string): Promise<boolean> => {
    const current = dataRef.current
    const project = (current.trashedProjects ?? []).find((p) => p.id === id)
    if (!project) return false
    const taskCount = (current.trashedTasks ?? []).filter((t) => t.projectId === id).length
    return runMutation(
      (operationId) => taskActionRequest(`/api/projects/${encodeURIComponent(id)}/purge`, { operationId }),
      taskCount > 0
        ? `已永久删除项目「${project.name}」及 ${taskCount} 项任务`
        : `已永久删除项目「${project.name}」`,
    )
  }

  const trashTask = async (id: string): Promise<boolean> => {
    const current = dataRef.current
    const task = current.tasks.find((t) => t.id === id)
    if (!task) return false
    const ok = await runMutation(
      (operationId) => taskActionRequest(`/api/tasks/${encodeURIComponent(id)}/trash`, {
        expectedVersion: task.version ?? 1,
        operationId,
      }),
      `已将 ${task.id} 移入垃圾箱`,
      { label: '撤销', onClick: () => { void restoreTask(id) } },
    )
    if (ok) onClearDetailAndForm(id)
    return ok
  }

  const purgeTask = async (id: string): Promise<boolean> => {
    const current = dataRef.current
    if (!(current.trashedTasks ?? []).some((t) => t.id === id)) return false
    return runMutation(
      (operationId) => taskActionRequest(`/api/tasks/${encodeURIComponent(id)}/purge`, { operationId }),
      `已永久删除 ${id}`,
    )
  }

  const emptyTrash = async (): Promise<boolean> => {
    const current = dataRef.current
    const taskCount = current.trashedTasks?.length ?? 0
    const projectCount = current.trashedProjects?.length ?? 0
    if (taskCount === 0 && projectCount === 0) return false
    const parts: string[] = []
    if (projectCount > 0) parts.push(`${projectCount} 个项目`)
    if (taskCount > 0) parts.push(`${taskCount} 项任务`)
    return runMutation(
      (operationId) => taskActionRequest('/api/trash/empty', { operationId }),
      `已清空垃圾箱（永久删除 ${parts.join('、')}）`,
    )
  }

  return {
    initial,
    clearPrivateData,
    authenticationRevoked,
    data,
    setData,
    connected,
    boardLoaded,
    sseLive,
    serviceError,
    setServiceError,
    hasLegacyData,
    saving,
    setSaving,
    restarting,
    supervisorState,
    setSupervisorState,
    queueStatus,
    nowTick,
    codexModels,
    setCodexModels,
    modelsLoaded,
    setModelsLoaded,
    modelsLoading,
    modelsError,
    setModelsError,
    pairingPrompt,
    setPairingPrompt,
    pairingModalOpen,
    syncNowRef,
    toast,
    setToast,
    loadCodexModels,
    refreshSupervisor,
    restart,
    commit,
    requestDecision,
    moveTask,
    decideTask,
    toggleChecklist,
    addComment,
    saveCoordination,
    saveTask,
    trashTask,
    restoreTask,
    purgeTask,
    trashProject,
    restoreProject,
    purgeProject,
    emptyTrash,
  }
}
