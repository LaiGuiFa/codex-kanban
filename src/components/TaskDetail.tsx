import { useCallback, useContext, useEffect, useRef, useState } from 'react'
import {
  Bot,
  Check,
  ChevronDown,
  Clock3,
  Code2,
  FileSearch,
  FileText,
  FolderOpen,
  ListChecks,
  Lock,
  MessageSquare,
  Pencil,
  Play,
  Plus,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Trash2,
} from 'lucide-react'
import {
  isTaskProjectLocked,
  MAX_COMMENT_TEXT,
  modelLabel,
  STATUSES,
  TASK_DECISIONS,
  type Project,
  type Status,
  type Task,
  type TaskDecision,
} from '../data'
import type { CodexModel } from '../codex-types'
import type { ExecutionSummary } from '../execution-overview'
import { loadUiPreferences, saveUiPreferences, type DetailTab } from '../ui-preferences'
import { taskLocationUrl } from '../task-location'
import { Attachments } from '../Attachments'
import { GitDiff } from '../GitDiff'
import { serviceRequest } from '../api'
import type { GitPatch } from '../git-types'
import { formatDiffFeedback, MAX_DIFF_FEEDBACK, type DiffFeedback } from '../diff-feedback'
import { DiffFeedbackEditor } from './DiffFeedbackEditor'
import { CodexPanel, type CodexStatusSummary } from '../CodexPanel'
import { ReviewPanel, type ReviewStatusSummary } from '../ReviewPanel'
import { Modal, ProjectDot, relativeTime, SavingContext, STATUS_ICONS, UrgencyMark } from './ui'
import { TaskDecisionForm } from './TaskDecisionForm'
import { TaskDiscussion } from './TaskDiscussion'
import { TaskCoordinationPanel } from './TaskCoordinationPanel'
import { MarkdownView } from './MarkdownView'
import type { BoardData } from '../data'
import type { TaskCoordination } from '../task-coordination'

export function TaskDetail({
  task,
  board,
  onSaveCoordination,
  onUnsavedFeedbackChange,
  onOpenTask,
  project,
  codexModels,
  modelsLoaded,
  executionOverview,
  reviewOverview,
  initialTab = 'overview',
  onTabChange,
  onModelsLoaded,
  onClose,
  onEdit,
  onMove,
  onDelete,
  feedback,
  unavailable,
  decision,
  onRequestDecision,
  onCancelDecision,
  onDecide,
  onToggleChecklist,
  onComment,
  reworkCount,
  maxReworkCycles,
  onOpenSupervisor,
  onRefreshSupervisor,
}: {
  task: Task
  board?: Pick<BoardData, 'tasks' | 'trashedTasks'>
  onUnsavedFeedbackChange?: (dirty: boolean) => void
  onSaveCoordination?: (coordination: TaskCoordination, expectedVersion: number) => Promise<boolean>
  onOpenTask?: (id: string) => void
  project?: Project
  codexModels: CodexModel[]
  modelsLoaded?: boolean
  executionOverview?: ExecutionSummary
  reviewOverview?: ReviewStatusSummary
  initialTab?: DetailTab
  onTabChange?: (tab: DetailTab) => void
  onModelsLoaded: (models: CodexModel[]) => void
  onClose: () => void
  onEdit: () => void
  onMove: (status: Status) => void
  onDelete: () => void
  feedback?: string
  unavailable?: boolean
  decision: TaskDecision | null
  onRequestDecision: (decision: TaskDecision) => void
  onCancelDecision: () => void
  onDecide: (note: string, allowIncomplete: boolean) => Promise<boolean>
  onToggleChecklist: (itemId: string) => void
  onComment: (body: string) => Promise<boolean>
  reworkCount: number
  maxReworkCycles: number
  onOpenSupervisor: (taskId: string) => void
  onRefreshSupervisor: () => Promise<void>
}) {
  const saving = useContext(SavingContext)
  const [showDiff, setShowDiff] = useState(false)
  const [diffFeedback, setDiffFeedback] = useState<DiffFeedback[]>([])
  const feedbackRef = useRef(diffFeedback)
  feedbackRef.current = diffFeedback
  const [feedbackBusy, setFeedbackBusy] = useState(false)
  const busyRef = useRef(false)
  const alive = useRef(true)
  const validationSequence = useRef(0)
  const scope = `${task.id}\0${task.projectId}\0${project?.id ?? ''}\0${project?.path ?? ''}\0${task.targetBranch ?? ''}`
  const scopeRef = useRef(scope)
  if (scopeRef.current !== scope) { scopeRef.current = scope; validationSequence.current++ }
  const [feedbackError, setFeedbackError] = useState('')
  const [continuationFeedback, setContinuationFeedback] = useState<{ id: string; text: string }>()
  const endpoint = `/api/projects/${encodeURIComponent(project?.id ?? '')}/git?taskId=${encodeURIComponent(task.id)}`
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  useEffect(() => {
    const dirty = diffFeedback.length > 0
    onUnsavedFeedbackChange?.(dirty)
    const warn = (event: BeforeUnloadEvent) => { if (dirty) { event.preventDefault(); event.returnValue = '' } }
    window.addEventListener('beforeunload', warn)
    return () => { onUnsavedFeedbackChange?.(false); window.removeEventListener('beforeunload', warn) }
  }, [diffFeedback.length, onUnsavedFeedbackChange])
  const checkFeedback = useCallback(async () => {
    const validation = ++validationSequence.current
    const requestedScope = scopeRef.current
    const snapshot = feedbackRef.current
    if (!snapshot.length || !project?.path) return []
    const requests = new Map<string, Promise<GitPatch | undefined>>()
    for (const item of snapshot) {
      const key = `${item.mode}\0${item.path}`
      if (!requests.has(key)) requests.set(key, serviceRequest(`${endpoint}&mode=${item.mode}&path=${encodeURIComponent(item.path)}`).then((value) => value as GitPatch).catch(() => undefined))
    }
    const results = new Map<string, GitPatch | undefined>()
    await Promise.all([...requests].map(async ([key, request]) => { results.set(key, await request) }))
    const checked = snapshot.map((item): DiffFeedback => {
      const patch = results.get(`${item.mode}\0${item.path}`)
      return { ...item, state: item.projectId !== project.id || item.taskId !== task.id ? 'stale' : !patch ? 'unchecked' : patch.version !== item.version || patch.binary || patch.truncated ? 'stale' : 'current' }
    })
    if (!alive.current || validation !== validationSequence.current || requestedScope !== scopeRef.current) return []
    setDiffFeedback((current) => current.map((item) => ({ ...item, state: checked.find((entry) => entry.id === item.id)?.state ?? item.state })))
    return checked
  }, [endpoint, project?.path, project?.id, task.id])
  const refreshFeedback = useCallback(() => { if (!busyRef.current && !document.hidden) void checkFeedback() }, [checkFeedback])
  useEffect(() => {
    if (!diffFeedback.length) return
    refreshFeedback()
    const timer = setInterval(refreshFeedback, 15_000)
    window.addEventListener('focus', refreshFeedback)
    return () => { clearInterval(timer); window.removeEventListener('focus', refreshFeedback) }
  }, [diffFeedback.length, refreshFeedback, task.version])
  const exportFeedback = async (destination: 'check' | 'comment' | 'continue') => {
    if (busyRef.current) return
    busyRef.current = true; setFeedbackBusy(true); setFeedbackError('')
    try {
      const checked = await checkFeedback()
      if (!alive.current || destination === 'check') return
      if (!checked.length || checked.some((item) => item.state !== 'current')) throw new Error('有过期或未核对的意见，请先重新定位；原上下文和输入已保留。')
      if (checked.some((item) => !item.comment.trim())) throw new Error('请填写每条意见，或删除不需要的意见。')
      const text = formatDiffFeedback(checked)
      const max = destination === 'comment' ? MAX_COMMENT_TEXT : 10_000
      if (text.length > max) throw new Error(`汇总超过 ${max} 字，请精简或分批保存；当前草稿已保留。`)
      if (destination === 'comment') {
        if (!await onComment(text)) throw new Error('保存评论未成功，草稿已保留，请核对后重试。')
        if (alive.current) setDiffFeedback([])
      } else {
        setContinuationFeedback({ id: crypto.randomUUID(), text }); setShowDiff(false); selectTab('codex')
      }
    } catch (error) { if (alive.current) setFeedbackError(error instanceof Error ? error.message : '反馈操作失败，草稿已保留。') }
    finally { busyRef.current = false; if (alive.current) setFeedbackBusy(false) }
  }
  const confirmLeave = () => {
    if (busyRef.current) { setFeedbackError('正在核对或保存反馈，请稍后再关闭。'); return false }
    return !feedbackRef.current.length || window.confirm('当前任务有未保存的行内反馈。离开将丢弃这些草稿，确定继续？')
  }
  const feedbackEditor = <DiffFeedbackEditor items={diffFeedback} busy={feedbackBusy} error={feedbackError} onChange={setDiffFeedback} onCheck={() => void exportFeedback('check')} onSave={() => void exportFeedback('comment')} onContinue={() => void exportFeedback('continue')} />

  const [layoutPrefs] = useState(loadUiPreferences)
  const [split, setSplit] = useState(layoutPrefs.detailSplit)
  const [ratio, setRatio] = useState(layoutPrefs.detailRatio)
  const [wide, setWide] = useState(() => window.innerWidth >= 1280)
  const [layoutNotice, setLayoutNotice] = useState('')
  const workbench = useRef<HTMLDivElement>(null)
  const draggingSplit = useRef(false)
  const splitActive = split && wide && Boolean(project)
  useEffect(() => {
    const resize = () => setWide(window.innerWidth >= 1280)
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [])
  useEffect(() => { saveUiPreferences({ detailSplit: split, detailRatio: ratio }) }, [split, ratio])
  const [openedTabs, setOpenedTabs] = useState(() => new Set<DetailTab>([initialTab]))
  const [activeTab, setActiveTab] = useState<DetailTab>(initialTab)
  useEffect(() => { setActiveTab(initialTab); setOpenedTabs((tabs) => new Set([...tabs, initialTab])) }, [initialTab])
  const selectTab = (tab: DetailTab) => {
    setActiveTab(tab)
    setOpenedTabs((tabs) => new Set([...tabs, tab]))
    onTabChange?.(tab)
  }
  const [loadedCodexSummary, setCodexSummary] = useState<CodexStatusSummary>({ count: 0, hasPendingApproval: false })
  const [loadedReviewSummary, setReviewSummary] = useState<ReviewStatusSummary>({ count: 0, running: false })
  const codexSummary = openedTabs.has('codex') ? loadedCodexSummary : { count: 0, hasPendingApproval: Boolean(executionOverview && (executionOverview.pendingApprovalCount > 0 || executionOverview.status === 'waiting_approval')), liveStatus: executionOverview?.status }
  const reviewSummary = openedTabs.has('review') ? loadedReviewSummary : reviewOverview ?? { count: 0, running: false }
  const handleCodexSummary = useCallback((summary: CodexStatusSummary) => setCodexSummary(summary), [])
  const handleReviewSummary = useCallback((summary: ReviewStatusSummary) => setReviewSummary(summary), [])

  const status = STATUSES.find((s) => s.id === task.status)!
  const StatusIcon = STATUS_ICONS[task.status]
  const checked = task.checklist.filter((item) => item.checked).length
  const totalChecklist = task.checklist.length
  const checklistPct = totalChecklist > 0 ? Math.round((checked / totalChecklist) * 100) : 0
  const waiting = task.status === 'in_review' || task.status === 'in_acceptance'

  const codexBadge = codexSummary.hasPendingApproval
    ? { text: '待审批', tone: 'warn' }
    : codexSummary.liveStatus === 'running' || codexSummary.liveStatus === 'starting'
      ? { text: '执行中', tone: 'live' }
      : codexSummary.liveStatus === 'queued'
        ? { text: '排队中', tone: 'warn' }
        : codexSummary.count > 0
          ? { text: String(codexSummary.count), tone: 'neutral' }
          : !openedTabs.has('codex') && executionOverview ? { text: '有记录', tone: 'neutral' } : null

  const reviewBadge = reviewSummary.running
    ? { text: '审查中', tone: 'live' }
    : reviewSummary.latestVerdict === 'pass'
      ? { text: '通过', tone: 'pass' }
      : reviewSummary.latestVerdict === 'needs_evidence'
        ? { text: '待补依据', tone: 'warn' }
      : reviewSummary.latestVerdict === 'changes_requested' || reviewSummary.latestVerdict === 'failed'
        ? { text: '需修改', tone: 'warn' }
        : reviewSummary.count > 0
          ? { text: String(reviewSummary.count), tone: 'neutral' }
          : null

  const renderDiff = () => project && <GitDiff project={project} taskId={task.id} taskVersion={task.version} feedbackEditor={feedbackEditor} onRefreshFeedback={refreshFeedback} onAddFeedback={(item) => {
    if (busyRef.current) return
    if (feedbackRef.current.length >= MAX_DIFF_FEEDBACK) { setFeedbackError('最多保留 20 条意见，请先保存或删除。'); return }
    setDiffFeedback((items) => [...items, item]); setFeedbackError('')
  }} />

  return (
    <Modal
      title={task.title}
      headerMeta={
        <>
          <span className="task-id-chip">{task.id}</span>
          <span className="status-pill" style={{ color: status.color }}>
            <StatusIcon size={12} />
            {status.label}
          </span>
          <UrgencyMark value={task.urgency} />
        </>
      }
      headerActions={
        <>
          {project && <button type="button" className="button secondary compact-btn" aria-pressed={split} onClick={() => { setSplit((value) => !value); setShowDiff(false) }}>{split ? '页签布局' : '双栏对照'}</button>}
          <button type="button" className="text-button" onClick={() => { setSplit(false); setRatio(55); setShowDiff(false); selectTab('overview'); setLayoutNotice('已恢复默认布局。') }}>恢复默认布局</button>
          <button type="button" className="text-button" onClick={async () => {
            try { await navigator.clipboard.writeText(taskLocationUrl(window.location.href, { projectId: task.projectId, taskId: task.id, tab: activeTab })); setLayoutNotice('任务链接已复制。') }
            catch { setLayoutNotice('复制失败，请从地址栏复制任务定位链接。') }
          }}>复制任务链接</button>
          <button type="button" className="button secondary compact-btn" disabled={unavailable || saving} onClick={() => { if (confirmLeave()) onEdit() }}>
            <Pencil size={13} />
            编辑
          </button>
          <button
            type="button"
            className="button secondary compact-btn detail-trash-header-btn"
            aria-label="移入垃圾箱"
            title="移入垃圾箱（可随时还原）"
            disabled={unavailable || saving}
            onClick={() => { if (confirmLeave()) onDelete() }}
          >
            <Trash2 size={13} />
            移入垃圾箱
          </button>
        </>
      }
      onClose={() => { if (confirmLeave()) onClose() }}
      className={`detail-modal ${splitActive ? 'detail-modal-split' : ''}`}
      feedback={feedback}
      unavailable={unavailable}
    >
      {decision && (
        <div className="detail-decision-banner">
          <div className="workflow-heading">
            <ShieldCheck size={16} />
            <div>
              <strong>{TASK_DECISIONS[decision].label}</strong>
              <p>确认后流转至「{STATUSES.find((s) => s.id === TASK_DECISIONS[decision].to)!.label}」</p>
            </div>
          </div>
          <TaskDecisionForm key={decision} task={task} decision={decision} onSubmit={onDecide} onCancel={onCancelDecision} />
        </div>
      )}

      {layoutNotice && <p className="detail-next-action" role="status">{layoutNotice}</p>}
      {split && !wide && <p className="detail-next-action" role="status">窗口较窄，已回到页签布局；双栏偏好与反馈草稿保留。</p>}
      <div className="detail-next-action" role="status">
        {codexSummary.hasPendingApproval ? <button type="button" className="text-button" onClick={() => selectTab('codex')}>有待审批事项，前往执行页签人工处理</button> : reviewSummary.latestVerdict === 'needs_evidence' ? <button type="button" className="text-button" onClick={() => selectTab('review')}>审查待补依据，前往核对具体缺口</button> : task.status === 'in_acceptance' ? '下一步：核对执行报告、审查局限与验收清单，再人工验收。' : task.status === 'in_review' ? '下一步：核对审查结论与证据，待补依据不等于代码返工。' : task.status === 'in_progress' ? '下一步：关注执行/审批，核对改动与验证后再人工提交审查。' : task.status === 'done' ? '已人工验收；历史报告仍须按其适用版本核对。' : '下一步：核对任务范围、交接与共享决定，再人工启动。'}
      </div>
      {!showDiff && !splitActive && <div className="detail-feedback-host">{feedbackEditor}</div>}
      <div ref={workbench} className={`detail-workbench ${splitActive ? 'is-split' : ''}`} style={splitActive ? { gridTemplateColumns: `minmax(620px, ${ratio}fr) 8px minmax(380px, ${100 - ratio}fr)` } : undefined}>
      <div className="detail-workspace">
        <div className="detail-main">
          <nav className="detail-tabs" role="tablist" aria-label="任务信息分类">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'overview'}
              className={`detail-tab ${activeTab === 'overview' ? 'is-active' : ''}`}
              onClick={() => selectTab('overview')}
            >
              <FileText size={14} />
              <span>需求与验收</span>
              {totalChecklist > 0 && (
                <span className={`tab-badge ${waiting && checked < totalChecklist ? 'tone-warn' : 'tone-neutral'}`}>
                  {checked}/{totalChecklist}
                </span>
              )}
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'codex'}
              className={`detail-tab ${activeTab === 'codex' ? 'is-active' : ''}`}
              onClick={() => selectTab('codex')}
            >
              <Play size={14} />
              <span>Codex 执行</span>
              {codexBadge && <span className={`tab-badge tone-${codexBadge.tone}`}>{codexBadge.text}</span>}
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'review'}
              className={`detail-tab ${activeTab === 'review' ? 'is-active' : ''}`}
              onClick={() => selectTab('review')}
            >
              <FileSearch size={14} />
              <span>代码审查</span>
              {reviewBadge && <span className={`tab-badge tone-${reviewBadge.tone}`}>{reviewBadge.text}</span>}
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'discussion'}
              className={`detail-tab ${activeTab === 'discussion' ? 'is-active' : ''}`}
              onClick={() => selectTab('discussion')}
            >
              <MessageSquare size={14} />
              <span>评论与动态</span>
              {task.activity.length > 0 && <span className="tab-badge tone-neutral">{task.activity.length}</span>}
            </button>
          </nav>

          <div className="detail-tab-scroll">
            {openedTabs.has('overview') && (
              <div className="detail-tab-pane" role="tabpanel" hidden={activeTab !== 'overview'}>
                <section className="detail-card" aria-label="任务描述">
                  <div className="detail-card-header">
                    <div className="detail-card-title">
                      <FileText size={15} />
                      <h4>任务描述</h4>
                    </div>
                    {!task.description && (
                      <button type="button" className="text-button inline-tool-btn" onClick={() => { if (confirmLeave()) onEdit() }}>
                        <Pencil size={12} />补充描述
                      </button>
                    )}
                  </div>
                  {task.description ? (
                    <div className="detail-description detail-markdown">
                      <MarkdownView content={task.description} />
                    </div>
                  ) : (
                    <p className="detail-description muted">
                      还没有填写任务描述，点击右上角「编辑」可补充背景与需求细节。
                    </p>
                  )}
                </section>

                <section className="detail-card" aria-label="任务验收清单">
                  <div className="detail-card-header">
                    <div className="detail-card-title">
                      <ListChecks size={15} />
                      <h4>验收清单</h4>
                    </div>
                    {totalChecklist > 0 ? (
                      <span className={`checklist-progress ${waiting && checked < totalChecklist ? 'checklist-pending' : ''}`}>
                        {checked}/{totalChecklist} 已完成 ({checklistPct}%)
                      </span>
                    ) : (
                      <button type="button" className="text-button inline-tool-btn" onClick={() => { if (confirmLeave()) onEdit() }}>
                        <Plus size={12} />添加条件
                      </button>
                    )}
                  </div>
                  {totalChecklist > 0 ? (
                    <>
                      <div className="checklist-progress-bar" aria-hidden="true">
                        <span style={{ width: `${checklistPct}%` }} />
                      </div>
                      <ul className="detail-checklist">
                        {task.checklist.map((item) => (
                          <li key={item.id} className={item.checked ? 'is-checked' : waiting ? 'needs-check' : ''}>
                            <label>
                              <input type="checkbox" checked={item.checked} onChange={() => onToggleChecklist(item.id)} />
                              <span>{item.text}</span>
                            </label>
                          </li>
                        ))}
                      </ul>
                    </>
                  ) : (
                    <p className="detail-empty compact-empty">尚未添加验收条件，编辑任务可添加核对清单。</p>
                  )}
                </section>

                {board && onSaveCoordination && <TaskCoordinationPanel task={task} board={board} disabled={unavailable || saving} onSave={onSaveCoordination} onOpenTask={onOpenTask} />}

                <div className="detail-card">
                  <Attachments value={task.attachments ?? []} taskId={task.id} />
                </div>
              </div>
            )}

            {openedTabs.has('codex') && <div className="detail-tab-pane" role="tabpanel" hidden={activeTab !== 'codex'}>
              <CodexPanel
                key={task.id}
                task={task}
                project={project}
                active={activeTab === 'codex'}
                reviewFeedback={continuationFeedback}
                initialModels={codexModels}
                initialModelsLoaded={modelsLoaded}
                onModelsLoaded={onModelsLoaded}
                onStatusSummary={handleCodexSummary}
              />
            </div>}

            {openedTabs.has('review') && <div className="detail-tab-pane" role="tabpanel" hidden={activeTab !== 'review'}>
              <ReviewPanel
                active={activeTab === 'review'}
                task={task}
                project={project}
                reworkCount={reworkCount}
                maxReworkCycles={maxReworkCycles}
                onOpenSupervisor={(id) => { if (confirmLeave()) onOpenSupervisor(id) }}
                onRefreshSupervisor={onRefreshSupervisor}
                onStatusSummary={handleReviewSummary}
              />
            </div>}

            {openedTabs.has('discussion') && (
              <div className="detail-tab-pane" role="tabpanel" hidden={activeTab !== 'discussion'}>
                <TaskDiscussion task={task} onComment={onComment} />
              </div>
            )}
          </div>
        </div>

        <aside className="detail-sidebar" aria-label="任务属性与操作">
          {(waiting || task.status === 'in_progress') && !decision && (
            <section className="sidebar-workflow-card" aria-label="审查与验收">
              <div className="sidebar-workflow-head">
                {task.status === 'in_progress' ? <Code2 size={15} /> : <ShieldCheck size={15} />}
                <strong>{task.status === 'in_progress' ? '准备提交审查' : task.status === 'in_review' ? '等待审查确认' : '等待人工验收'}</strong>
              </div>
              <p>
                {task.status === 'in_progress'
                  ? '实现完成后可提交进入审查流程。'
                  : task.status === 'in_review'
                    ? '确认实现符合需求后移交人工验收。'
                    : '核对清单后可确认交付或退回修改。'}
              </p>
              <div className="sidebar-workflow-actions">
                {task.status === 'in_progress' ? (
                  <button type="button" className="button primary full-width" onClick={() => onMove('in_review')}>
                    <Code2 size={14} />提交审查
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className="button primary full-width"
                      onClick={() => onRequestDecision(task.status === 'in_review' ? 'review_pass' : 'acceptance_pass')}
                    >
                      <Check size={14} />{task.status === 'in_review' ? '审查通过' : '验收通过'}
                    </button>
                    <button
                      type="button"
                      className="button secondary full-width"
                      onClick={() => onRequestDecision(task.status === 'in_review' ? 'review_reject' : 'acceptance_reject')}
                    >
                      退回修改
                    </button>
                  </>
                )}
              </div>
            </section>
          )}

          <section className="sidebar-section-block" aria-label="任务属性">
            <div className="sidebar-section-title">
              <SlidersHorizontal size={13} />
              <span>任务属性</span>
            </div>

            <div className="sidebar-prop-list">
              <div className="sidebar-prop-item">
                <label htmlFor="detail-status" className="sidebar-prop-label">任务状态</label>
                <div className="select-wrap sidebar-status-select">
                  <select id="detail-status" value={task.status} onChange={(e) => onMove(e.target.value as Status)}>
                    {STATUSES.map((s) => (
                      <option
                        key={s.id}
                        value={s.id}
                        disabled={waiting && s.id !== task.status && s.id !== 'todo' && s.id !== (task.status === 'in_review' ? 'in_acceptance' : 'done')}
                      >
                        {s.label}
                      </option>
                    ))}
                  </select>
                  <ChevronDown size={13} />
                </div>
              </div>

              <div className="sidebar-prop-item">
                <span className="sidebar-prop-label">所属项目</span>
                <div className="sidebar-prop-value">
                  <ProjectDot project={project} />
                  {project && (
                    <div className="sidebar-project-path" title={project.path || '未设置项目目录'}>
                      <FolderOpen size={12} />
                      <span>{project.path || '未设置项目目录'}</span>
                    </div>
                  )}
                  {isTaskProjectLocked(task) && (
                    <span className="sidebar-lock-note">
                      <Lock size={11} />已锁定开始时的项目快照
                    </span>
                  )}
                </div>
              </div>

              <div className="sidebar-prop-item">
                <span className="sidebar-prop-label">默认模型</span>
                <span className="model-detail">
                  <Sparkles size={13} />
                  {modelLabel(task.modelId, codexModels)}
                </span>
              </div>
              <div className="sidebar-prop-item">
                <span className="sidebar-prop-label">目标分支</span>
                <span className="sidebar-prop-value">{task.targetBranch ?? '未绑定（Git 项目执行前需编辑确认）'}</span>
              </div>
            </div>
          </section>

          <section className="sidebar-section-block" aria-label="协作与工具">
            <div className="sidebar-section-title">
              <Code2 size={13} />
              <span>协作与工具</span>
            </div>
            <div className="sidebar-tool-actions">
              {project && (
                <button
                  type="button"
                  className="button secondary full-width"
                  disabled={!project.path}
                  title={!project.path ? '请先在项目中设置 Git 目录' : '查看项目工作区 Git diff'}
                  onClick={() => { if (splitActive) workbench.current?.querySelector<HTMLElement>('.detail-diff-pane button')?.focus(); else setShowDiff(true) }}
                >
                  <Code2 size={14} />查看项目 Git diff
                </button>
              )}
              {task.status !== 'done' && (
                <button type="button" className="button secondary full-width" onClick={() => { if (confirmLeave()) onOpenSupervisor(task.id) }}>
                  <Bot size={14} />请主管分析 / 优化
                </button>
              )}
            </div>
          </section>

          <div className="sidebar-bottom-meta">
            <div className="detail-time">
              <span>
                <Clock3 size={12} />
                创建于 {new Date(task.createdAt).toLocaleString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
              </span>
              <span>更新于 {relativeTime(task.updatedAt)}</span>
            </div>

            <button
              type="button"
              className="sidebar-delete-trigger"
              aria-label="移入垃圾箱"
              title="移入垃圾箱，可随时还原"
              onClick={() => { if (confirmLeave()) onDelete() }}
            >
              <Trash2 size={13} />
              移入垃圾箱
            </button>
          </div>
        </aside>
      </div>

      {splitActive && <>
        <div className="detail-splitter" role="separator" aria-label="调整执行与差异宽度" aria-orientation="vertical" aria-valuemin={35} aria-valuemax={65} aria-valuenow={Math.round(ratio)} tabIndex={0}
          onKeyDown={(event) => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) { event.preventDefault(); setRatio((value) => event.key === 'Home' ? 35 : event.key === 'End' ? 65 : Math.max(35, Math.min(65, value + (event.key === 'ArrowLeft' ? -2 : 2)))) } }}
          onPointerDown={(event) => { draggingSplit.current = true; event.currentTarget.setPointerCapture(event.pointerId); event.preventDefault() }}
          onPointerMove={(event) => { if (!draggingSplit.current || !workbench.current) return; const rect = workbench.current.getBoundingClientRect(); setRatio(Math.max(35, Math.min(65, (event.clientX - rect.left) / rect.width * 100))) }}
          onPointerUp={() => { draggingSplit.current = false }} onPointerCancel={() => { draggingSplit.current = false }} onLostPointerCapture={() => { draggingSplit.current = false }}
        />
        <section className="detail-diff-pane" aria-label="并排文件差异">{renderDiff()}</section>
      </>}
      </div>
      {!splitActive && showDiff && project && (
        <Modal title="项目 Git diff" onClose={() => setShowDiff(false)} className="git-modal">
          {renderDiff()}
        </Modal>
      )}
    </Modal>
  )
}
