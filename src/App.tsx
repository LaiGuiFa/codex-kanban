import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ArrowDownWideNarrow,
  Bot,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleCheck,
  Clock3,
  Code2,
  Columns3,
  Folder,
  FolderOpen,
  GripVertical,
  List,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  X,
} from 'lucide-react'
import {
  MAX_IN_PROGRESS_TASKS,
  taskProject,
  URGENCIES,
  type Project,
  type Status,
  type Task,
  type TaskDecision,
  type Urgency,
} from './data'
import { AgentSettings } from './AgentSettings'
import { BrowserSettings, OneTimeKeyPairing } from './BrowserSettings'
import { SupervisorDrawer, SupervisorPromptForm } from './SupervisorDrawer'
import { DRAG_TYPE, formatCooldown, Modal, SavingContext } from './components/ui'
import { Sidebar } from './components/Sidebar'
import { BoardView } from './components/BoardView'
import { ListView } from './components/ListView'
import { TrashView } from './components/TrashView'
import { TaskForm } from './components/TaskForm'
import { TaskDetail } from './components/TaskDetail'
import { summarizeReviews } from './ReviewPanel'
import { ProjectForm } from './components/ProjectForm'
import { useBoardWorkspace } from './hooks/useBoardWorkspace'
import { useKeyboardShortcuts } from './hooks/useKeyboardShortcuts'
import { useExecutionOverview } from './hooks/useExecutionOverview'
import { NotificationSettings } from './components/NotificationSettings'
import { readTaskLocation, taskLocationUrl, type TaskLocation } from './task-location'
import { ATTENTION_LABELS, matchesAttention, type AttentionFilter } from './execution-overview'
import {
  isProjectAvailable,
  loadUiPreferences,
  saveUiPreferences,
  type BoardSortMode,
  type BoardViewMode,
  type DetailTab,
} from './ui-preferences'

export function App() {
  const [initialPrefs] = useState(loadUiPreferences)
  const [initialLocation] = useState(() => readTaskLocation(window.location.search))
  const [pendingLocation, setPendingLocation] = useState<TaskLocation | null>(initialLocation)
  const navigateTaskRef = useRef<(id: string, tab: DetailTab) => void>(() => {})
  const routeStarted = useRef(false)
  const previousUrl = useRef(window.location.href)
  const historyIndex = useRef(Number.isSafeInteger(window.history.state?.kanbanLocationIndex) ? Number(window.history.state.kanbanLocationIndex) : 0)
  const displayedHistoryIndex = useRef(historyIndex.current)
  const pendingPop = useRef<{ index: number | null } | null>(null)
  const restoringHistory = useRef(false)
  const replaceLocation = useRef(false)
  const [section, setSection] = useState<'tasks' | 'trash'>(initialLocation ? 'tasks' : initialPrefs.section)
  const [projectId, setProjectId] = useState(initialLocation?.projectId ?? initialPrefs.projectId)
  const [urgency, setUrgency] = useState<'all' | Urgency>(initialPrefs.urgency)
  const [query, setQuery] = useState(initialPrefs.query)
  const [sort, setSort] = useState<BoardSortMode>(initialPrefs.sort)
  const [view, setView] = useState<BoardViewMode>(initialPrefs.view)
  const [form, setForm] = useState<{ task?: Task; status: Status } | null>(null)
  const [detailId, setDetailId] = useState<string | null>(
    initialLocation ? initialLocation.taskId : initialPrefs.section === 'tasks' && !initialPrefs.supervisorOpen ? initialPrefs.detailId : null,
  )
  const [detailTab, setDetailTab] = useState<DetailTab>(initialLocation?.tab ?? initialPrefs.detailTab)
  const [decision, setDecision] = useState<{ taskId: string; kind: TaskDecision } | null>(null)
  const [projectForm, setProjectForm] = useState<{ project?: Project } | null>(null)
  const [confirmTrashProject, setConfirmTrashProject] = useState<Project | null>(null)
  const [agentSettings, setAgentSettings] = useState(false)
  const [browserSettings, setBrowserSettings] = useState(false)
  const [supervisorOpen, setSupervisorOpen] = useState(initialLocation ? false : initialPrefs.supervisorOpen)
  const [supervisorPromptOpen, setSupervisorPromptOpen] = useState(false)
  const [supervisorFocusTaskId, setSupervisorFocusTaskId] = useState<string | undefined>(undefined)
  const [dragId, setDragId] = useState<string | null>(null)
  const [dropStatus, setDropStatus] = useState<Status | null>(null)
  const [dropTrash, setDropTrash] = useState(false)
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(initialPrefs.sidebarCollapsed)
  const searchRef = useRef<HTMLInputElement>(null)
  const [attention, setAttention] = useState<AttentionFilter>('all')
  const unsavedFeedback = useRef(false)
  const detailIdRef = useRef(detailId)
  detailIdRef.current = detailId
  const handleUnsavedFeedback = useCallback((dirty: boolean) => { unsavedFeedback.current = dirty }, [])
  const allowTaskSwitch = (id: string | null) => detailIdRef.current === id || !unsavedFeedback.current || window.confirm('当前任务有未保存的行内反馈。切换任务将丢弃这些草稿，确定继续？')
  const openExecution = useCallback((id: string) => navigateTaskRef.current(id, 'codex'), [])
  const openTaskDetail = useCallback((id: string) => navigateTaskRef.current(id, 'overview'), [])

  const handleClearDetailAndForm = useCallback((taskId: string) => {
    setDetailId((current) => {
      if (current === taskId) {
        setDecision(null)
        setDetailTab('overview')
        return null
      }
      return current
    })
    setForm((current) => current?.task?.id === taskId ? null : current)
  }, [])

  const handleCloseFormAndSelectProject = useCallback((taskProjectId: string) => {
    setForm(null)
    setSection('tasks')
    setQuery('')
    setUrgency('all')
    setProjectId((current) => current !== 'all' && current !== taskProjectId ? taskProjectId : current)
  }, [])

  const handleOpenDecision = useCallback((taskId: string, kind: TaskDecision) => {
    setDetailId((current) => {
      if (current !== taskId) setDetailTab('overview')
      return taskId
    })
    setDecision({ taskId, kind })
  }, [])

  const handleClearDecision = useCallback(() => setDecision(null), [])

  const handleProjectTrashed = useCallback((trashedProjectId: string) => {
    setProjectId((current) => (current === trashedProjectId ? 'all' : current))
    setProjectForm((current) => (current?.project?.id === trashedProjectId ? null : current))
    setConfirmTrashProject((current) => (current?.id === trashedProjectId ? null : current))
    setForm((current) => (current?.task?.projectId === trashedProjectId ? null : current))
  }, [])

  const workspace = useBoardWorkspace({
    browserSettingsOpen: browserSettings,
    supervisorOpen,
    onClearDetailAndForm: handleClearDetailAndForm,
    onProjectTrashed: handleProjectTrashed,
    onCloseFormAndSelectProject: handleCloseFormAndSelectProject,
    onOpenDecision: handleOpenDecision,
    onClearDecision: handleClearDecision,
  })

  const {
    initial,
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
  } = workspace
  const executionOverview = useExecutionOverview(connected, data.tasks, openExecution, workspace.clearPrivateData)

  const trashedTasks = data.trashedTasks ?? []
  const trashedProjects = data.trashedProjects ?? []
  const trashedTotalCount = trashedTasks.length + trashedProjects.length
  const activeProject = data.projects.find((p) => p.id === projectId)

  const getProjectTrashBlocker = useCallback((project: Project): string | undefined => {
    const inProgress = data.tasks.filter((t) => t.projectId === project.id && t.status === 'in_progress')
    if (inProgress.length > 0) {
      return `项目「${project.name}」有 ${inProgress.length} 个进行中的任务（${inProgress.map((t) => t.id).join('、')}），请先完成或移出「进行中」后再移入垃圾箱。`
    }
    const queued = (queueStatus?.queuedRuns ?? []).filter((entry) => entry.projectId === project.id)
    if (queued.length > 0) {
      return `项目「${project.name}」有任务正在排队执行（${queued.map((entry) => entry.taskId).join('、')}），请先取消排队后再移入垃圾箱。`
    }
    const activeReviews = (supervisorState?.reviews ?? []).filter(
      (review) => review.projectId === project.id && (review.status === 'running' || review.status === 'queued'),
    )
    if (activeReviews.length > 0) {
      return `项目「${project.name}」有任务正在排队或执行代码审查（${[...new Set(activeReviews.map((r) => r.taskId))].join('、')}），请等待审查结束后再移入垃圾箱。`
    }
    return undefined
  }, [data.tasks, queueStatus, supervisorState])

  const requestTrashProject = (project: Project) => {
    const blocker = getProjectTrashBlocker(project)
    if (blocker) {
      setToast({ text: blocker, error: true })
      return
    }
    setConfirmTrashProject(project)
  }

  const openNewTask = useCallback((status: Status = 'todo') => {
    if (data.projects.length === 0) {
      setToast({ text: '暂无活跃项目，请先新建项目或从垃圾箱还原项目。', error: true })
      return
    }
    setForm({ status })
  }, [data.projects.length, setToast])
  const locationReady = boardLoaded && connected && !pairingModalOpen && !workspace.authenticationRevoked
  const cancelLocation = () => {
    const pop = pendingPop.current
    pendingPop.current = null
    setPendingLocation(null)
    if (!pop) return
    const delta = pop?.index == null ? 0 : displayedHistoryIndex.current - pop.index
    if (delta) {
      restoringHistory.current = true
      window.history.go(delta)
    } else {
      // 非本应用创建的历史项没有索引，追加返回点，保留目标项供以后再次访问。
      historyIndex.current++
      displayedHistoryIndex.current = historyIndex.current
      window.history.pushState({ kanbanLocationIndex: historyIndex.current }, '', previousUrl.current)
    }
  }
  navigateTaskRef.current = (id, tab) => {
    if (saving || form) { setToast({ text: '请先完成或关闭当前编辑，再打开任务定位。', error: true }); return }
    pendingPop.current = null
    setPendingLocation({ projectId: 'all', taskId: id, tab })
  }
  useEffect(() => {
    const pop = (event: PopStateEvent) => {
      const index = Number.isSafeInteger(event.state?.kanbanLocationIndex) ? Number(event.state.kanbanLocationIndex) : null
      if (index !== null) historyIndex.current = index
      if (restoringHistory.current) { restoringHistory.current = false; return }
      pendingPop.current = { index }
      const location = readTaskLocation(window.location.search) ?? { projectId: 'all', taskId: null, tab: 'overview' as const }
      if (saving || form) {
        cancelLocation()
        return
      }
      setPendingLocation(location)
    }
    window.addEventListener('popstate', pop)
    return () => window.removeEventListener('popstate', pop)
  }, [saving, form])
  useEffect(() => {
    if (!locationReady || !pendingLocation) return
    const target = data.tasks.find((task) => task.id === pendingLocation.taskId)
    // 导航可能等待断线恢复；落地时重新核对等待期间新增的草稿与保存状态。
    if (saving || form || !allowTaskSwitch(target?.id ?? null)) {
      cancelLocation()
      return
    }
    replaceLocation.current = pendingPop.current !== null
    pendingPop.current = null
    setSection('tasks'); setSupervisorOpen(false)
    if (detailIdRef.current !== target?.id) setDecision(null)
    if (pendingLocation.taskId && !target) {
      const trashed = data.trashedTasks?.some((task) => task.id === pendingLocation.taskId)
      setToast({ text: trashed ? '该任务位于垃圾箱，请还原后再打开。' : '该任务已删除或当前台账不可用。', error: true })
      if (trashed) setSection('trash')
    }
    setProjectId(target?.projectId ?? (isProjectAvailable(pendingLocation.projectId, data.projects) ? pendingLocation.projectId : 'all'))
    setDetailId(target?.id ?? null)
    setDetailTab(target ? pendingLocation.tab : 'overview')
    setPendingLocation(null)
  }, [locationReady, pendingLocation, data.tasks, data.trashedTasks, data.projects, setToast, saving, form])
  useEffect(() => {
    if (!locationReady || pendingLocation || restoringHistory.current) return
    const target = data.tasks.find((task) => task.id === detailId)
    const url = taskLocationUrl(window.location.href, { projectId: target?.projectId ?? projectId, taskId: section === 'tasks' ? detailId : null, tab: detailTab })
    if (url !== window.location.href || !routeStarted.current) {
      if (routeStarted.current && !replaceLocation.current) {
        historyIndex.current++
        window.history.pushState({ kanbanLocationIndex: historyIndex.current }, '', url)
      } else window.history.replaceState({ kanbanLocationIndex: historyIndex.current }, '', url)
    }
    replaceLocation.current = false
    displayedHistoryIndex.current = historyIndex.current
    previousUrl.current = url
    routeStarted.current = true
  }, [locationReady, pendingLocation, section, projectId, detailId, detailTab, data.tasks])

  const liveDetail = data.tasks.find((t) => t.id === detailId)
  const detailSnapshot = useRef<Task | undefined>(undefined)
  if (workspace.authenticationRevoked) detailSnapshot.current = undefined
  else if (liveDetail) detailSnapshot.current = liveDetail
  const detail = liveDetail ?? (detailSnapshot.current?.id === detailId ? detailSnapshot.current : undefined)
  const supervisorDrawerOpen = supervisorOpen && boardLoaded && connected && !pairingModalOpen

  useEffect(() => {
    if (!boardLoaded) return
    if (!isProjectAvailable(projectId, data.projects)) {
      setProjectId('all')
    }
  }, [boardLoaded, data.projects, projectId])

  useEffect(() => {
    if (!boardLoaded || !detailId) return
    if (!data.tasks.some((t) => t.id === detailId) && detailSnapshot.current?.id !== detailId) {
      setDetailId(null)
      setDetailTab('overview')
      setDecision(null)
    }
  }, [boardLoaded, data.tasks, detailId])

  useEffect(() => {
    saveUiPreferences({
      section,
      projectId,
      urgency,
      query,
      sort,
      view,
      sidebarCollapsed,
      detailId,
      detailTab: detailId ? detailTab : 'overview',
      supervisorOpen,
    })
  }, [section, projectId, urgency, query, sort, view, sidebarCollapsed, detailId, detailTab, supervisorOpen])

  const projectTasks = data.tasks.filter((t) => projectId === 'all' || t.projectId === projectId)
  const done = projectTasks.filter((t) => t.status === 'done').length
  const active = projectTasks.filter((t) => t.status === 'in_progress').length
  const reviewing = projectTasks.filter((t) => t.status === 'in_review' || t.status === 'in_acceptance').length
  const needle = query.trim().toLowerCase()
  const ranks: Record<Urgency, number> = { urgent: 0, normal: 1, relaxed: 2 }
  const filtered = projectTasks
    .filter((task) => matchesAttention(task, executionOverview.summaries.find((entry) => entry.taskId === task.id), attention))
    .filter((t) =>
      (urgency === 'all' || t.urgency === urgency) &&
      (!needle || `${t.id} ${t.title} ${t.description}`.toLowerCase().includes(needle)),
    )
    .sort((a, b) =>
      sort === 'urgency'
        ? ranks[a.urgency] - ranks[b.urgency] || b.updatedAt - a.updatedAt
        : sort === 'updated'
          ? b.updatedAt - a.updatedAt
          : b.createdAt - a.createdAt,
    )

  useEffect(() => {
    if (form || detailId || projectForm || confirmTrashProject) {
      setToast((current) => (current?.error ? null : current))
    }
  }, [form, detailId, projectForm, confirmTrashProject, setToast])

  useKeyboardShortcuts({
    disabled: Boolean(form || detail || projectForm || confirmTrashProject || agentSettings || browserSettings || pairingModalOpen || supervisorDrawerOpen),
    searchRef,
    onNewTask: useCallback(() => openNewTask('todo'), [openNewTask]),
  })

  const handlePaired = () => {
    setPairingPrompt(null)
    setBrowserSettings(false)
    setServiceError('')
    setToast({ text: '浏览器配对成功，已记住当前浏览器' })
    void syncNowRef.current()
  }

  const openSupervisorForTask = (taskId?: string) => {
    setDetailId(null)
    setDetailTab('overview')
    setDecision(null)
    setSupervisorFocusTaskId(taskId)
    setSupervisorOpen(true)
    void refreshSupervisor()
  }

  const selectProject = (id: string) => {
    setSection('tasks')
    setProjectId(id)
    setSidebarOpen(false)
  }

  const openTrash = () => {
    setSection('trash')
    setDetailId(null)
    setDetailTab('overview')
    setDecision(null)
    setSidebarOpen(false)
  }

  const resetFilters = () => {
    setQuery('')
    setUrgency('all')
    setAttention('all')
  }

  const hasFilters = Boolean(needle || urgency !== 'all' || attention !== 'all')
  const completionPct = projectTasks.length ? Math.round((done / projectTasks.length) * 100) : 0

  return (
    <SavingContext.Provider value={saving}>
      <div className={`app-shell ${sidebarCollapsed ? 'sidebar-collapsed' : ''} ${section === 'tasks' && view === 'board' ? 'is-board-view' : ''}`}>
        <Sidebar
          data={data}
          trashedCount={trashedTotalCount}
          section={section}
          projectId={projectId}
          sidebarOpen={sidebarOpen}
          connected={connected}
          saving={saving}
          activeCount={active}
          syncLabel={sseLive ? '实时推送已连接' : '自动轮询同步'}
          dragId={dragId}
          dropTrash={dropTrash}
          onCloseMobile={() => setSidebarOpen(false)}
          onSelectProject={selectProject}
          onResetFilters={resetFilters}
          onOpenTrash={openTrash}
          onNewProject={() => setProjectForm({})}
          onEditProject={(project) => setProjectForm({ project })}
          onTrashProject={requestTrashProject}
          getProjectTrashBlocker={getProjectTrashBlocker}
          onDragTrashOver={() => { setDropStatus(null); setDropTrash(true) }}
          onDragTrashLeave={() => setDropTrash(false)}
          onDropTrash={(id) => {
            setDragId(null)
            setDropStatus(null)
            setDropTrash(false)
            void trashTask(id)
          }}
        />

        <main className="main">
          <header className="topbar">
            <div className="breadcrumb">
              <button
                className="icon-button desktop-menu"
                aria-label={sidebarCollapsed ? '展开左侧菜单' : '收起左侧菜单'}
                title={sidebarCollapsed ? '展开左侧菜单' : '收起左侧菜单'}
                aria-expanded={!sidebarCollapsed}
                aria-controls="workspace-sidebar"
                onClick={() => setSidebarCollapsed((current) => !current)}
              >
                {sidebarCollapsed ? <PanelLeftOpen size={17} /> : <PanelLeftClose size={17} />}
              </button>
              <button
                className="icon-button mobile-menu"
                aria-label="打开导航"
                aria-expanded={sidebarOpen}
                aria-controls="workspace-sidebar"
                onClick={() => setSidebarOpen(true)}
              >
                <Columns3 size={17} />
              </button>
              <button
                type="button"
                className="breadcrumb-home"
                onClick={() => { selectProject('all'); resetFilters() }}
              >
                工作空间
              </button>
              <ChevronRight size={13} />
              <span className="breadcrumb-current">
                {section === 'trash' ? (
                  <>
                    <Trash2 size={13} className="breadcrumb-trash-icon" />
                    垃圾箱
                  </>
                ) : (
                  <>
                    {activeProject && <i className="breadcrumb-dot" style={{ backgroundColor: activeProject.color }} />}
                    {activeProject?.name ?? '全部任务'}
                  </>
                )}
              </span>
            </div>

            <div className="topbar-right">
              <NotificationSettings />
              <button
                className={`button supervisor-trigger ${supervisorState?.busy ? 'is-busy' : ''}`}
                disabled={!connected}
                onClick={() => openSupervisorForTask(undefined)}
              >
                <Bot size={14} />
                <span>主管助手</span>
                {supervisorState?.busy && <span className="supervisor-live-dot" title={supervisorState.activeReason ?? '主管处理中'} />}
                {(supervisorState?.unreadCount ?? 0) > 0 && (
                  <span className="supervisor-unread-badge">{supervisorState!.unreadCount > 99 ? '99+' : supervisorState!.unreadCount}</span>
                )}
              </button>

              <div className="topbar-utility-group">
                <button className="topbar-ghost-btn" onClick={() => setAgentSettings(true)}>
                  <Code2 size={14} />
                  <span>Agent 工具</span>
                </button>
                <button className="topbar-ghost-btn browser-auth-button" onClick={() => setBrowserSettings(true)}>
                  <span className={`status-tiny-dot ${connected ? 'is-online' : ''}`} />
                  <span>浏览器认证</span>
                </button>
                <button
                  className="topbar-ghost-btn"
                  disabled={!connected || saving}
                  title="重启本地服务"
                  onClick={() => void restart()}
                >
                  <RefreshCw size={13} className={restarting ? 'spin-icon' : ''} />
                  <span>{restarting ? '重启中…' : '重启'}</span>
                </button>
              </div>
            </div>
          </header>

          <div className="workspace-content">
            {section === 'trash' ? (
              <TrashView
                tasks={trashedTasks}
                projects={data.projects}
                trashedProjects={trashedProjects}
                codexModels={codexModels}
                boardLoaded={boardLoaded}
                disabled={!connected || saving}
                onBack={() => setSection('tasks')}
                onRestore={(id) => { void restoreTask(id) }}
                onPurge={(id) => { void purgeTask(id) }}
                onRestoreProject={(id) => { void restoreProject(id) }}
                onPurgeProject={(id) => { void purgeProject(id) }}
                onEmpty={() => { void emptyTrash() }}
              />
            ) : (
              <>
                <section className="workspace-header" aria-label="工作区概览">
                  <div className="workspace-title-group">
                    <div className="workspace-title-line">
                      {activeProject && <span className="workspace-project-dot" style={{ backgroundColor: activeProject.color }} />}
                      <h1>{activeProject?.name ?? '全部任务'}</h1>
                      <span className="title-badge">{projectTasks.length}</span>
                      {activeProject && (
                        <>
                          <button
                            type="button"
                            className="text-button workspace-edit-project"
                            disabled={!connected || saving}
                            onClick={() => setProjectForm({ project: activeProject })}
                          >
                            <Pencil size={12} />编辑项目
                          </button>
                          <button
                            type="button"
                            className={`text-button workspace-trash-project ${getProjectTrashBlocker(activeProject) ? 'is-blocked' : ''}`}
                            disabled={!connected || saving}
                            title={getProjectTrashBlocker(activeProject) ?? `将项目 ${activeProject.name} 移入垃圾箱`}
                            onClick={() => requestTrashProject(activeProject)}
                          >
                            <Trash2 size={12} />移入垃圾箱
                          </button>
                        </>
                      )}
                    </div>
                    {activeProject && (
                      <div className="workspace-project-path" title={activeProject.path || '未设置项目目录'}>
                        <FolderOpen size={12} />
                        <span>{activeProject.path || '未设置项目目录（可在编辑项目中配置 Git 根目录）'}</span>
                      </div>
                    )}
                  </div>

                  <div className="workspace-header-right">
                    <div className="workspace-stats" aria-label="任务统计">
                      <div className="stat-pill">
                        <span className="stat-dot stat-progress" />
                        <span className="stat-label">进行中</span>
                        <strong>{active}/{MAX_IN_PROGRESS_TASKS}</strong>
                      </div>
                      <div className="stat-pill">
                        <span className="stat-dot stat-review" />
                        <span className="stat-label">待审/验收</span>
                        <strong>{reviewing}</strong>
                      </div>
                      <div className="stat-pill stat-pill-done">
                        <span className="stat-dot stat-done" />
                        <span className="stat-label">已完成</span>
                        <strong>{done}</strong>
                        <span className="stat-pct">{completionPct}%</span>
                      </div>
                    </div>

                    <button className="button primary new-task-button" onClick={() => openNewTask('todo')}>
                      <Plus size={16} />
                      <span>新建任务</span>
                      <kbd>N</kbd>
                    </button>
                  </div>
                </section>

                <section className="board-panel" aria-label="任务管理">
                  <div className="board-toolbar">
                    <div className="toolbar-left">
                      <div className="view-switch" aria-label="视图切换">
                        <button aria-pressed={view === 'board'} className={view === 'board' ? 'selected' : ''} onClick={() => setView('board')}>
                          <Columns3 size={14} />看板
                        </button>
                        <button aria-pressed={view === 'list'} className={view === 'list' ? 'selected' : ''} onClick={() => setView('list')}>
                          <List size={15} />列表
                        </button>
                      </div>

                      <div className="urgency-filter-pills" role="group" aria-label="按紧急程度筛选">
                        <button type="button" aria-pressed={urgency === 'all'} className={urgency === 'all' ? 'is-active' : ''} onClick={() => setUrgency('all')}>
                          全部
                        </button>
                        {(['urgent', 'normal', 'relaxed'] as const).map((level) => (
                          <button
                            key={level}
                            type="button"
                            aria-pressed={urgency === level}
                            className={`pill-${level} ${urgency === level ? 'is-active' : ''}`}
                            onClick={() => setUrgency(urgency === level ? 'all' : level)}
                          >
                            {URGENCIES[level]}
                          </button>
                        ))}
                      </div>

                      {hasFilters && (
                        <div className="filter-summary">
                          <span>匹配 {filtered.length} 项</span>
                          <button type="button" className="text-button filter-reset-btn" onClick={resetFilters}>
                            <X size={12} />重置
                          </button>
                        </div>
                      )}
                    </div>

                    <div className="toolbar-actions">
                      <label className="toolbar-select"><select aria-label="待处理事项" value={attention} onChange={(event) => setAttention(event.target.value as AttentionFilter)}>
                        {Object.entries(ATTENTION_LABELS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                      </select></label>
                      <div className="search-box">
                        <Search size={14} />
                        <input
                          ref={searchRef}
                          aria-label="搜索任务"
                          placeholder="搜索任务…"
                          value={query}
                          onChange={(e) => setQuery(e.target.value)}
                        />
                        {query ? (
                          <button className="icon-button" aria-label="清空搜索" onClick={() => setQuery('')}>
                            <X size={13} />
                          </button>
                        ) : (
                          <kbd>Ctrl K</kbd>
                        )}
                      </div>

                      <label className="toolbar-select project-filter-select">
                        <Folder size={13} />
                        <select aria-label="筛选项目" value={activeProject ? projectId : 'all'} onChange={(e) => setProjectId(e.target.value)}>
                          <option value="all">全部项目</option>
                          {data.projects.map((p) => (
                            <option key={p.id} value={p.id}>{p.name}</option>
                          ))}
                        </select>
                        <ChevronDown size={12} />
                      </label>

                      <label className="toolbar-select sort-select">
                        <ArrowDownWideNarrow size={14} />
                        <select aria-label="任务排序" value={sort} onChange={(e) => setSort(e.target.value as BoardSortMode)}>
                          <option value="created">创建时间</option>
                          <option value="updated">最近更新</option>
                          <option value="urgency">紧急优先</option>
                        </select>
                        <ChevronDown size={12} />
                      </label>

                      <button
                        type="button"
                        className={`toolbar-trash-btn ${trashedTotalCount > 0 ? 'has-items' : ''}`}
                        aria-label={`打开垃圾箱（${trashedTotalCount} 项）`}
                        title="打开垃圾箱"
                        onClick={openTrash}
                      >
                        <Trash2 size={13} />
                        <span>垃圾箱</span>
                        {trashedTotalCount > 0 && <span className="toolbar-trash-badge">{trashedTotalCount}</span>}
                      </button>
                    </div>
                  </div>

                  {queueStatus && (queueStatus.queuedRuns.length > 0 || queueStatus.coolingSlots.length > 0 || queueStatus.nextReadyAt) && (
                    <div className="execution-queue-bar" role="status">
                      <span className="queue-bar-stat">
                        <Clock3 size={13} />
                        进行中并发：{queueStatus.inProgressCount}/{queueStatus.maxConcurrent}
                      </span>
                      {queueStatus.nextReadyAt && (
                        <span className="queue-bar-cooldown">
                          执行间隔等待中：预计 <strong>{formatCooldown(queueStatus.nextReadyAt, nowTick)}</strong> 后可启动下一任务
                        </span>
                      )}
                      {queueStatus.queuedRuns.length > 0 && (
                        <span className="queue-bar-list">
                          排队中（{queueStatus.queuedRuns.length}）：
                          {queueStatus.queuedRuns.map((entry) => (
                            <button key={entry.runId} type="button" className="supervisor-task-link" onClick={() => openTaskDetail(entry.taskId)}>
                              #{entry.position} {entry.taskId}
                            </button>
                          ))}
                        </span>
                      )}
                    </div>
                  )}

                  {executionOverview.stale && connected && <p className="storage-warning" role="status">执行摘要暂未同步，请打开执行面板核对；恢复连接后自动重读。</p>}
                  {serviceError && !pairingModalOpen && (
                    <div className="storage-warning" role="alert">
                      <span>{serviceError}</span>
                      {!connected && pairingPrompt && (
                        <div className="pairing-recovery">
                          <button
                            className="button primary compact-btn"
                            onClick={() => setPairingPrompt((current) => current ? { ...current, dismissed: false } : { status: 'available', dismissed: false })}
                          >
                            输入配对码
                          </button>
                        </div>
                      )}
                    </div>
                  )}

                  {connected && data.revision === 0 && hasLegacyData && (
                    <div className="storage-warning" role="status">
                      <span>{initial.error ? '浏览器旧数据无法读取，原始数据已保留。' : `发现 ${initial.data.tasks.length} 项旧浏览器任务，可导入到本机台账，原数据仍保留。`}</span>
                      {!initial.error && <button className="button secondary compact-btn" onClick={() => { void commit(initial.data, '旧任务已导入，浏览器原数据仍保留', true) }}>导入旧任务</button>}
                    </div>
                  )}

                  {view === 'board' ? (
                    <BoardView
                      filtered={filtered}
                      coordinationBoard={data}
                      projects={data.projects}
                      codexModels={codexModels}
                      queueStatus={queueStatus}
                      nowTick={nowTick}
                      dragId={dragId}
                      dropStatus={dropStatus}
                      hasFilters={hasFilters}
                      onSetDragId={setDragId}
                      onSetDropStatus={setDropStatus}
                      onSetDropTrash={setDropTrash}
                      onMoveTask={(id, status) => { void moveTask(id, status) }}
                      onOpenTask={openTaskDetail}
                      executions={executionOverview.summaries}
                      onOpenExecution={openExecution}
                      onTrashTask={(id) => { void trashTask(id) }}
                      onQuickAdd={(status) => openNewTask(status)}
                      onResetFilters={resetFilters}
                    />
                  ) : (
                    <ListView
                      filtered={filtered}
                      coordinationBoard={data}
                      projects={data.projects}
                      codexModels={codexModels}
                      hasFilters={hasFilters}
                      onOpenTask={openTaskDetail}
                      executions={executionOverview.summaries}
                      onOpenExecution={openExecution}
                      onTrashTask={(id) => { void trashTask(id) }}
                      onResetFilters={resetFilters}
                      onNewTask={() => openNewTask('todo')}
                    />
                  )}

                  <footer className="board-footer">
                    <span>
                      <GripVertical size={12} />
                      {view === 'board'
                        ? `拖动卡片可流转状态或拖至底部垃圾箱 · 进行中并发上限 ${MAX_IN_PROGRESS_TASKS} 个（主管与代码审查不占名额）`
                        : `点击任务行可查看详情，点击右侧图标可移入垃圾箱 · 进行中并发上限 ${MAX_IN_PROGRESS_TASKS} 个`}
                    </span>
                    <span>
                      共 {filtered.length} 项任务<span className="footer-dot">·</span>按 <kbd>N</kbd> 新建，<kbd>Ctrl K</kbd> 搜索
                    </span>
                  </footer>
                </section>
              </>
            )}
          </div>
        </main>

        {dragId && section === 'tasks' && (
          <div
            className={`trash-drop-dock ${dropTrash ? 'is-over' : ''}`}
            role="region"
            aria-label="拖放到这里移入垃圾箱"
            onDragOver={(e) => {
              if (e.dataTransfer.types.includes(DRAG_TYPE)) {
                e.preventDefault()
                e.dataTransfer.dropEffect = 'move'
                setDropStatus(null)
                setDropTrash(true)
              }
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropTrash(false)
            }}
            onDrop={(e) => {
              e.preventDefault()
              const id = e.dataTransfer.getData(DRAG_TYPE)
              setDragId(null)
              setDropStatus(null)
              setDropTrash(false)
              if (id) void trashTask(id)
            }}
          >
            <span className="trash-drop-icon">
              <Trash2 size={18} />
            </span>
            <div className="trash-drop-text">
              <strong>{dropTrash ? '松手移入垃圾箱' : '拖放到这里移入垃圾箱'}</strong>
              <span>移入后可随时在垃圾箱中还原</span>
            </div>
          </div>
        )}

        {form && !workspace.authenticationRevoked && (
          <TaskForm
            key={form.task?.id ?? `new-${form.status}`}
            projects={data.projects}
            codexModels={codexModels}
            modelsLoaded={modelsLoaded}
            modelsLoading={modelsLoading}
            modelsError={modelsError}
            onRefreshModels={(targetProjectId, refresh) => void loadCodexModels({ projectId: targetProjectId, refresh })}
            task={form.task}
            initialProject={activeProject?.id}
            initialStatus={form.status}
            onClose={() => setForm(null)}
            onSave={(draft, status) => {
              void saveTask(form.task, draft, status).then((ok) => { if (ok && form.task) setForm(null) })
            }}
            onAttachmentBusy={setSaving}
            feedback={toast?.error ? toast.text : undefined}
          />
        )}
        {detail && !form && !workspace.authenticationRevoked && (
          <TaskDetail
            key={detail.id}
            onUnsavedFeedbackChange={handleUnsavedFeedback}
            task={detail}
            executionOverview={executionOverview.summaries.find((entry) => entry.taskId === detail.id)}
            reviewOverview={summarizeReviews((supervisorState?.reviews ?? []).filter((entry) => entry.taskId === detail.id))}
            board={data}
            onSaveCoordination={(coordination, expectedVersion) => saveCoordination(detail.id, coordination, expectedVersion)}
            onOpenTask={openTaskDetail}
            codexModels={codexModels}
            modelsLoaded={modelsLoaded}
            initialTab={detailTab}
            onTabChange={setDetailTab}
            onModelsLoaded={(models) => { setCodexModels(models); setModelsLoaded(true); setModelsError('') }}
            unavailable={!liveDetail}
            project={taskProject(detail, data.projects)}
            onClose={() => { setDetailId(null); setDetailTab('overview'); setDecision(null) }}
            onEdit={() => {
              setForm({ task: detail, status: detail.status })
              setDetailId(null)
              setDetailTab('overview')
              setDecision(null)
            }}
            onMove={(s) => { void moveTask(detail.id, s) }}
            decision={decision?.taskId === detail.id ? decision.kind : null}
            onRequestDecision={(kind) => requestDecision(detail, kind)}
            onCancelDecision={() => setDecision(null)}
            onDecide={(note, allowIncomplete) => decision?.taskId === detail.id
              ? decideTask(detail.id, decision.kind, note, allowIncomplete) : Promise.resolve(false)}
            onToggleChecklist={(itemId) => toggleChecklist(detail.id, itemId)}
            onComment={(body) => addComment(detail.id, body)}
            reworkCount={supervisorState?.reworkCounts[detail.id] ?? 0}
            maxReworkCycles={supervisorState?.config.maxReworkCycles ?? 2}
            onOpenSupervisor={(taskId) => openSupervisorForTask(taskId)}
            onRefreshSupervisor={refreshSupervisor}
            feedback={!liveDetail ? '任务已在其他页面删除。当前草稿仍保留，请复制需要的内容后关闭。' : toast?.error ? toast.text : undefined}
            onDelete={() => { void trashTask(detail.id) }}
          />
        )}
        {projectForm && (
          <ProjectForm
            project={projectForm.project}
            taskCount={projectForm.project ? data.tasks.filter((t) => t.projectId === projectForm.project!.id).length : 0}
            trashBlocker={projectForm.project ? getProjectTrashBlocker(projectForm.project) : undefined}
            onClose={() => setProjectForm(null)}
            feedback={toast?.error ? toast.text : undefined}
            onTrash={projectForm.project ? () => { void trashProject(projectForm.project!.id) } : undefined}
            onSave={async (name, path) => {
              const editing = projectForm.project
              if (editing && !data.projects.some((p) => p.id === editing.id && p.name === editing.name && p.path === editing.path && p.color === editing.color)) {
                setToast({ text: '项目在编辑期间已更新，请保留输入并重新打开最新项目后修改。', error: true })
                return
              }
              if (data.projects.some((p) => p.name === name && p.id !== editing?.id)) {
                setToast({ text: '已有同名项目，请使用其他名称。', error: true })
                return
              }
              const project: Project = {
                id: editing?.id ?? crypto.randomUUID(),
                name,
                path,
                color: editing?.color ?? ['#35967c', '#9981c3', '#c29759', '#648bc5'][data.projects.length % 4],
              }
              if (await commit({ ...data, projects: editing ? data.projects.map((p) => p.id === editing.id ? project : p) : [...data.projects, project] }, editing ? '项目信息已保存，已开始任务保留原项目信息' : '项目已创建')) {
                setProjectForm(null)
                selectProject(project.id)
                resetFilters()
              }
            }}
          />
        )}
        {confirmTrashProject && (
          <Modal
            title="将项目移入垃圾箱"
            onClose={() => setConfirmTrashProject(null)}
            className="project-modal"
            feedback={toast?.error ? toast.text : undefined}
          >
            <div className="modal-body">
              <div className="project-trash-summary">
                <span className="project-dot-mark" style={{ backgroundColor: confirmTrashProject.color }} />
                <strong>{confirmTrashProject.name}</strong>
              </div>
              <p className="modal-intro">
                {(() => {
                  const count = data.tasks.filter((t) => t.projectId === confirmTrashProject.id).length
                  return count > 0
                    ? `该项目下的全部 ${count} 项任务卡片将一并移入垃圾箱，并在垃圾箱内按项目分类保存。`
                    : '该项目下暂无活跃任务卡片，移入后将在垃圾箱内按项目分类保存。'
                })()}
              </p>
              <p className="field-caption">移入垃圾箱不会永久删除数据，可随时在垃圾箱中还原整个项目或单个任务。</p>
            </div>
            <footer className="modal-footer">
              <button className="button secondary" type="button" onClick={() => setConfirmTrashProject(null)}>
                取消
              </button>
              <button
                className="button danger"
                type="button"
                disabled={!connected || saving}
                onClick={() => {
                  const target = confirmTrashProject
                  void trashProject(target.id).then((ok) => {
                    if (ok) setConfirmTrashProject(null)
                  })
                }}
              >
                <Trash2 size={14} />
                确认移入垃圾箱
              </button>
            </footer>
          </Modal>
        )}
        {agentSettings && <Modal title="Agent 工具" onClose={() => setAgentSettings(false)} className="agent-modal"><AgentSettings projects={data.projects} onBusyChange={setSaving} /></Modal>}
        {browserSettings && (
          <Modal title="浏览器认证" onClose={() => setBrowserSettings(false)} className="project-modal">
            <BrowserSettings
              connected={connected}
              keyStatus={pairingPrompt?.status}
              onPaired={handlePaired}
              onRecheck={() => syncNowRef.current()}
              onBusyChange={setSaving}
            />
          </Modal>
        )}
        {pairingModalOpen && (
          <Modal title="浏览器配对" onClose={() => setPairingPrompt((current) => current ? { ...current, dismissed: true } : null)} className="project-modal">
            <div className="modal-body">
              <OneTimeKeyPairing
                keyStatus={pairingPrompt?.status}
                onPaired={handlePaired}
                onRecheck={() => syncNowRef.current()}
                onBusyChange={setSaving}
              />
            </div>
          </Modal>
        )}
        <SupervisorDrawer
          open={supervisorDrawerOpen}
          state={supervisorState}
          tasks={data.tasks}
          projects={data.projects}
          codexModels={codexModels}
          boardLoaded={boardLoaded}
          modelsLoaded={modelsLoaded}
          focusTaskId={supervisorFocusTaskId}
          onConsumeFocusTask={() => setSupervisorFocusTaskId(undefined)}
          onClose={() => setSupervisorOpen(false)}
          onStateChange={setSupervisorState}
          onRefresh={refreshSupervisor}
          onBoardUpdated={(nextBoard) => setData(nextBoard)}
          onOpenTask={openTaskDetail}
          onNotify={(text, error) => setToast({ text, error })}
          onAddPrompt={() => setSupervisorPromptOpen(true)}
        />
        {supervisorPromptOpen && (
          <Modal title="添加自定义提示词" onClose={() => setSupervisorPromptOpen(false)}>
            <SupervisorPromptForm
              onClose={() => setSupervisorPromptOpen(false)}
              onSaved={(next) => { setSupervisorState(next); setToast({ text: '自定义提示词已保存' }) }}
              onBusyChange={setSaving}
            />
          </Modal>
        )}
        {toast && (!toast.error || (!form && !detail && !projectForm && !confirmTrashProject)) && (
          <div className={`toast ${toast.error ? 'toast-error' : ''}`} role={toast.error ? 'alert' : 'status'}>
            {toast.error ? <Circle size={16} /> : <CircleCheck size={16} />}
            <span>{toast.text}</span>
            {toast.action && (
              <button
                type="button"
                className="toast-action-btn"
                onClick={() => {
                  const action = toast.action!
                  setToast(null)
                  action.onClick()
                }}
              >
                <RotateCcw size={12} />
                {toast.action.label}
              </button>
            )}
            <button className="icon-button" aria-label="关闭提示" onClick={() => setToast(null)}>
              <X size={14} />
            </button>
          </div>
        )}
      </div>
    </SavingContext.Provider>
  )
}
