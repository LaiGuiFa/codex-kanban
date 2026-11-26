import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from 'react'
import {
  ArrowDown,
  ArrowDownWideNarrow,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Bot,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleCheck,
  CircleDashed,
  Clock3,
  Code2,
  Columns3,
  FileSearch,
  FileText,
  Folder,
  FolderOpen,
  GripVertical,
  HardDrive,
  Inbox,
  LayoutGrid,
  List,
  ListChecks,
  Lock,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Paperclip,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Send,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react'
import {
  loadBoard,
  STATUSES,
  modelLabel,
  URGENCIES,
  ACTIVITY_LABELS,
  MAX_IN_PROGRESS_TASKS,
  MAX_CHECKLIST_ITEMS,
  MAX_CHECKLIST_TEXT,
  MAX_COMMENT_TEXT,
  MAX_TASK_ATTACHMENTS,
  TASK_DECISIONS,
  taskWithActivity,
  hasTaskId,
  isTaskProjectLocked,
  taskProject,
  type BoardData,
  type Project,
  type Status,
  type Task,
  type TaskDraft,
  type TaskDecision,
  type TrashedTask,
  type Urgency,
} from './data'
import { boardRequest, BoardRequestError, restartService, serviceRequest, type PairingKeyStatus } from './api'
import { AgentSettings } from './AgentSettings'
import { BrowserSettings, OneTimeKeyPairing } from './BrowserSettings'
import { Attachments } from './Attachments'
import { GitDiff } from './GitDiff'
import { CodexPanel, type CodexStatusSummary } from './CodexPanel'
import { SupervisorDrawer, SupervisorPromptForm } from './SupervisorDrawer'
import { ReviewPanel, type ReviewStatusSummary } from './ReviewPanel'
import type { CodexModel, CodexQueueSnapshot } from './codex-types'
import type { SupervisorState } from './supervisor-types'

const STATUS_ICONS = {
  saved: Inbox,
  todo: CircleDashed,
  in_progress: Clock3,
  in_review: Code2,
  in_acceptance: ShieldCheck,
  done: CircleCheck,
}
const DRAG_TYPE = 'application/x-kanban-task'
type View = 'board' | 'list'
type Sort = 'created' | 'updated' | 'urgency'
const SavingContext = createContext(false)

function formatCooldown(target?: number, now = Date.now()): string {
  if (!target) return ''
  const remain = Math.max(0, Math.ceil((target - now) / 1000))
  const m = Math.floor(remain / 60)
  const s = remain % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

function relativeTime(time: number): string {
  const minutes = Math.max(0, Math.floor((Date.now() - time) / 60_000))
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  if (minutes < 1_440) return `${Math.floor(minutes / 60)} 小时前`
  return `${Math.floor(minutes / 1_440)} 天前`
}

function UrgencyMark({ value, withLabel = true }: { value: Urgency; withLabel?: boolean }) {
  const Icon = value === 'urgent' ? ArrowUp : value === 'relaxed' ? ArrowDown : ArrowRight
  return (
    <span className={`urgency urgency-${value}`} title={URGENCIES[value]}>
      <Icon size={12} />
      {withLabel && URGENCIES[value]}
    </span>
  )
}

function ProjectDot({ project }: { project?: Project }) {
  return (
    <span className="project-label">
      <i style={{ backgroundColor: project?.color ?? '#8b929a' }} />
      {project?.name ?? '未分配项目'}
    </span>
  )
}

function Modal({
  children,
  title,
  subtitle,
  headerMeta,
  headerActions,
  onClose,
  className = '',
  feedback,
  unavailable = false,
}: {
  children: ReactNode
  title: string
  subtitle?: string
  headerMeta?: ReactNode
  headerActions?: ReactNode
  onClose: () => void
  className?: string
  feedback?: string
  unavailable?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const saving = useContext(SavingContext)
  const [copyMessage, setCopyMessage] = useState('')
  const titleId = useId()
  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    const target =
      dialog.querySelector<HTMLElement>('[data-autofocus]') ??
      dialog.querySelector<HTMLInputElement>('input:not([type="radio"]):not([type="checkbox"]):not([type="hidden"]):not([type="file"])')
    target?.focus()
    return () => dialog.close()
  }, [])
  return (
    <dialog
      ref={ref}
      className={`modal ${className}`}
      aria-labelledby={titleId}
      aria-busy={saving}
      onCancel={(e) => { if (e.target !== e.currentTarget) return; if (saving) e.preventDefault(); else onClose() }}
      onClick={(e) => {
        if (saving) return
        if (e.target === e.currentTarget) {
          const r = e.currentTarget.getBoundingClientRect()
          if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)
            onClose()
        }
      }}
    >
      <header className="modal-header">
        <div className="modal-header-main">
          {headerMeta && <div className="modal-header-meta">{headerMeta}</div>}
          <h2 id={titleId}>{title}</h2>
          {subtitle && <p className="modal-subtitle">{subtitle}</p>}
        </div>
        <div className="modal-header-actions">
          {headerActions}
          <button type="button" className="icon-button close-button" aria-label="关闭弹窗" onClick={onClose} disabled={saving}>
            <X size={18} />
          </button>
        </div>
      </header>
      {feedback && (
        <div className="modal-feedback" role="alert">
          {feedback}
        </div>
      )}
      {unavailable && (
        <div className="modal-feedback">
          <button type="button" className="button secondary" onClick={async () => {
            const text = Array.from(ref.current?.querySelectorAll('textarea') ?? []).map((input) => input.value).filter(Boolean).join('\n\n')
            try { await navigator.clipboard.writeText(text); setCopyMessage(text ? '草稿已复制' : '没有未提交的文字草稿') }
            catch { setCopyMessage('无法写入剪贴板；请保留此窗口并使用鼠标选择草稿。') }
          }}>复制草稿</button>
          <span role="status">{copyMessage}</span>
        </div>
      )}
      <fieldset className="modal-fields" disabled={saving || unavailable}>{children}</fieldset>
    </dialog>
  )
}

function TaskForm({
  projects,
  codexModels,
  modelsLoading,
  modelsError,
  onRefreshModels,
  task,
  initialProject,
  initialStatus,
  onClose,
  onSave,
  feedback,
  onAttachmentBusy,
}: {
  projects: Project[]
  codexModels: CodexModel[]
  modelsLoading: boolean
  modelsError: string
  onRefreshModels: (projectId: string, refresh?: boolean) => void
  task?: Task
  initialProject?: string
  initialStatus: Status
  onClose: () => void
  onSave: (draft: TaskDraft, status: Status) => void
  feedback?: string
  onAttachmentBusy: (busy: boolean) => void
}) {
  const [draft, setDraft] = useState<TaskDraft>(() => ({
    title: task?.title ?? '',
    description: task?.description ?? '',
    projectId: task?.projectId ?? initialProject ?? projects[0]?.id ?? '',
    modelId: task?.modelId ?? 'default',
    urgency: task?.urgency ?? 'normal',
    checklist: task?.checklist.map((item) => ({ ...item })) ?? [],
    attachments: task?.attachments?.map((file) => ({ ...file })) ?? [],
  }))
  const [checklistOpen, setChecklistOpen] = useState(() => (task?.checklist.length ?? 0) > 0)
  const [attachmentsOpen, setAttachmentsOpen] = useState(() => (task?.attachments?.length ?? 0) > 0)
  const [error, setError] = useState('')
  const form = useRef<HTMLFormElement>(null)
  const lockedProject = task && isTaskProjectLocked(task) ? taskProject(task, projects) : undefined
  const selectedProject = lockedProject ?? projects.find((p) => p.id === draft.projectId)
  const targetStatus = STATUSES.find((s) => s.id === initialStatus)!
  const TargetStatusIcon = STATUS_ICONS[initialStatus]

  const set = <K extends keyof TaskDraft>(key: K, value: TaskDraft[K]) => {
    setDraft((d) => ({ ...d, [key]: value }))
    setError('')
  }
  const addChecklistItem = () => {
    if (draft.checklist.length >= MAX_CHECKLIST_ITEMS) return
    setChecklistOpen(true)
    set('checklist', [...draft.checklist, { id: crypto.randomUUID(), text: '', checked: false }])
  }
  const submit = (status: Status) => {
    if (!form.current?.reportValidity()) return
    if (!draft.title.trim()) {
      setError('请输入任务标题，标题不能只有空格。')
      return
    }
    if (draft.checklist.some((item) => !item.text.trim())) {
      setChecklistOpen(true)
      setError('验收条件不能为空，请填写内容或移除空白项。')
      return
    }
    onSave({
      ...draft,
      title: draft.title.trim(),
      description: draft.description.trim(),
      checklist: draft.checklist.map((item) => ({ ...item, text: item.text.trim() })),
    }, status)
  }

  return (
    <Modal
      title={task ? '编辑任务' : '新建任务'}
      headerMeta={
        <>
          {task && <span className="task-id-chip">{task.id}</span>}
          <span className="status-pill" style={{ color: targetStatus.color }}>
            <TargetStatusIcon size={12} />
            {task ? targetStatus.label : `将放入「${targetStatus.label}」`}
          </span>
        </>
      }
      onClose={onClose}
      className="task-modal"
      feedback={feedback}
    >
      <form
        ref={form}
        className="modal-form"
        onSubmit={(e) => {
          e.preventDefault()
          submit(initialStatus)
        }}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
            e.preventDefault()
            form.current?.requestSubmit()
          }
        }}
      >
        <div className="task-form-layout">
          {/* 左侧：核心任务内容 + 可按需展开的补充项 */}
          <div className="task-form-main">
            <label className="field task-title-field">
              <span>
                任务标题 <em>*</em>
                <small>{draft.title.length}/100</small>
              </span>
              <input
                data-autofocus
                autoFocus
                required
                maxLength={100}
                placeholder="一句话说清要做什么，例如：实现项目筛选功能"
                value={draft.title}
                onChange={(e) => set('title', e.target.value)}
              />
            </label>

            <label className="field task-desc-field">
              <span>
                任务描述 <small>选填 · {draft.description.length.toLocaleString()}/10,000</small>
              </span>
              <textarea
                maxLength={10_000}
                rows={7}
                placeholder={'描述背景、目标、约束条件或预期结果…\n（简单任务可先留空，稍后再补充）'}
                value={draft.description}
                onChange={(e) => set('description', e.target.value)}
              />
            </label>

            {/* 按性质分组的选填补充区：默认折叠，减少新建时的表单压力 */}
            <div className="task-form-extras">
              <section className={`collapsible-card ${checklistOpen ? 'is-open' : ''}`}>
                <button
                  type="button"
                  className="collapsible-trigger"
                  aria-expanded={checklistOpen}
                  onClick={() => {
                    if (!checklistOpen && draft.checklist.length === 0) {
                      addChecklistItem()
                    } else {
                      setChecklistOpen((open) => !open)
                    }
                  }}
                >
                  <span className="collapsible-title">
                    <ListChecks size={15} />
                    <strong>验收清单</strong>
                    <span className="collapsible-badge">
                      {draft.checklist.length > 0 ? `${draft.checklist.length}/${MAX_CHECKLIST_ITEMS}` : '选填'}
                    </span>
                  </span>
                  <span className="collapsible-action">
                    {!checklistOpen && draft.checklist.length === 0 ? '点击添加' : checklistOpen ? '收起' : '展开'}
                    <ChevronDown size={14} />
                  </span>
                </button>
                {checklistOpen && (
                  <div className="collapsible-body">
                    <p className="collapsible-hint">写下完成标准，让审查和验收有据可依。修改已勾选项会重置状态。</p>
                    {draft.checklist.map((item, index) => (
                      <div className="checklist-editor-row" key={item.id}>
                        <span className="checklist-number">{index + 1}</span>
                        <input
                          aria-label={`验收条件 ${index + 1}`}
                          required
                          maxLength={MAX_CHECKLIST_TEXT}
                          placeholder="例如：筛选结果与项目选择一致"
                          value={item.text}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault()
                              if (item.text.trim() && draft.checklist.length < MAX_CHECKLIST_ITEMS) addChecklistItem()
                            }
                          }}
                          onChange={(e) => set('checklist', draft.checklist.map((entry) => entry.id === item.id
                            ? { ...entry, text: e.target.value, checked: false } : entry))}
                        />
                        <button
                          type="button"
                          className="icon-button"
                          aria-label={`移除验收条件 ${index + 1}`}
                          onClick={() => set('checklist', draft.checklist.filter((entry) => entry.id !== item.id))}
                        >
                          <X size={14} />
                        </button>
                      </div>
                    ))}
                    <button
                      className="checklist-add"
                      type="button"
                      disabled={draft.checklist.length >= MAX_CHECKLIST_ITEMS}
                      onClick={addChecklistItem}
                    >
                      <Plus size={14} />添加验收条件
                    </button>
                  </div>
                )}
              </section>

              <section className={`collapsible-card ${attachmentsOpen ? 'is-open' : ''}`}>
                <button
                  type="button"
                  className="collapsible-trigger"
                  aria-expanded={attachmentsOpen}
                  onClick={() => setAttachmentsOpen((open) => !open)}
                >
                  <span className="collapsible-title">
                    <Paperclip size={15} />
                    <strong>参考附件</strong>
                    <span className="collapsible-badge">
                      {(draft.attachments?.length ?? 0) > 0 ? `${draft.attachments!.length}/${MAX_TASK_ATTACHMENTS}` : '选填'}
                    </span>
                  </span>
                  <span className="collapsible-action">
                    {!attachmentsOpen && (draft.attachments?.length ?? 0) === 0 ? '上传文件' : attachmentsOpen ? '收起' : '展开'}
                    <ChevronDown size={14} />
                  </span>
                </button>
                {attachmentsOpen && (
                  <div className="collapsible-body">
                    <Attachments
                      hideHeader
                      value={draft.attachments ?? []}
                      onChange={(files) => set('attachments', files)}
                      onBusyChange={onAttachmentBusy}
                    />
                  </div>
                )}
              </section>
            </div>

            {error && (
              <p className="form-error form-error-box" role="alert">
                {error}
              </p>
            )}
          </div>

          {/* 右侧：基础属性与执行配置 */}
          <aside className="task-form-sidebar" aria-label="任务属性与配置">
            <div className="sidebar-section-block">
              <div className="sidebar-section-title">
                <SlidersHorizontal size={13} />
                <span>基础属性</span>
              </div>

              <label className="field">
                <span>
                  <span className="project-swatch" style={{ backgroundColor: selectedProject?.color ?? '#8b929a' }} />
                  所属项目 <em>*</em>
                </span>
                <div className="select-wrap">
                  <select required disabled={!!lockedProject} value={draft.projectId} onChange={(e) => set('projectId', e.target.value)}>
                    {(lockedProject ? [lockedProject] : projects).map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                  <ChevronDown size={14} />
                </div>
                {lockedProject && (
                  <span className="field-caption locked-caption">
                    <Lock size={11} />
                    已开始任务锁定原项目（{lockedProject.path || '未设置目录'}）
                  </span>
                )}
              </label>

              <fieldset className="field urgency-field">
                <legend>紧急程度</legend>
                <div className="urgency-options">
                  {(['relaxed', 'normal', 'urgent'] as const).map((u) => (
                    <label key={u} className={`urgency-option-${u} ${draft.urgency === u ? 'selected' : ''}`}>
                      <input
                        type="radio"
                        name="urgency"
                        value={u}
                        checked={draft.urgency === u}
                        onChange={() => set('urgency', u)}
                      />
                      <UrgencyMark value={u} />
                    </label>
                  ))}
                </div>
              </fieldset>
            </div>

            <div className="sidebar-section-block">
              <div className="sidebar-section-title">
                <Sparkles size={13} />
                <span>执行预设</span>
              </div>

              <label className="field">
                <span className="field-label-row">
                  <span className="field-label-main">默认执行模型</span>
                  <button
                    type="button"
                    className="text-button model-refresh-button"
                    disabled={modelsLoading}
                    onClick={() => onRefreshModels(draft.projectId, true)}
                  >
                    <RefreshCw size={11} className={modelsLoading ? 'spin-icon' : ''} />
                    {modelsLoading ? '读取中' : '刷新'}
                  </button>
                </span>
                <div className="select-wrap">
                  <select value={draft.modelId} onChange={(e) => set('modelId', e.target.value)}>
                    <option value="default">
                      跟随默认{codexModels.find((m) => m.isDefault) ? `（${codexModels.find((m) => m.isDefault)!.name}）` : ''}
                    </option>
                    {codexModels.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name}{m.isDefault ? '（默认）' : ''}
                      </option>
                    ))}
                    {draft.modelId !== 'default' && !codexModels.some((m) => m.id === draft.modelId) && (
                      <option value={draft.modelId}>{modelLabel(draft.modelId, codexModels)}</option>
                    )}
                  </select>
                  <ChevronDown size={14} />
                </div>
                {modelsLoading && codexModels.length === 0 && (
                  <span className="field-caption">正在从本机 Codex 读取模型…</span>
                )}
                {!modelsLoading && modelsError && (
                  <span className="field-caption">模型读取失败：{modelsError}</span>
                )}
              </label>

              <p className="sidebar-note">
                创建仅保存任务卡片，不会自动启动执行；保存后可在详情页按需启动 Codex 或代码审查。
              </p>
            </div>
          </aside>
        </div>

        <footer className="modal-footer">
          <span className="shortcut-hint">
            <kbd>Ctrl</kbd> + <kbd>Enter</kbd> 快速{task ? '保存' : '创建'}
          </span>
          <div className="footer-actions">
            {task ? (
              <button className="button secondary" type="button" onClick={onClose}>
                取消
              </button>
            ) : (
              <>
                <button className="text-button footer-cancel-btn" type="button" onClick={onClose}>
                  取消
                </button>
                <button className="button secondary" type="button" onClick={() => submit('saved')}>
                  <Inbox size={14} />
                  保存任务
                </button>
              </>
            )}
            <button className="button primary" type="submit">
              {task ? (
                <>
                  <Check size={15} />
                  保存修改
                </>
              ) : (
                <>
                  <Plus size={15} />
                  创建任务
                </>
              )}
            </button>
          </div>
        </footer>
      </form>
    </Modal>
  )
}

function TaskDecisionForm({
  task,
  decision,
  onSubmit,
  onCancel,
}: {
  task: Task
  decision: TaskDecision
  onSubmit: (note: string, allowIncomplete: boolean) => Promise<boolean>
  onCancel: () => void
}) {
  const [note, setNote] = useState('')
  const [allowIncomplete, setAllowIncomplete] = useState(false)
  const [error, setError] = useState('')
  const noteRef = useRef<HTMLTextAreaElement>(null)
  const action = TASK_DECISIONS[decision]
  const unchecked = task.checklist.filter((item) => !item.checked).length
  const needsConfirmation = decision === 'acceptance_pass' && unchecked > 0
  const noteLabel = action.needsReason ? '退回原因' : decision === 'review_pass' ? '审查意见' : '验收意见'

  useEffect(() => { noteRef.current?.focus() }, [])
  useEffect(() => { setAllowIncomplete(false) }, [task.checklist])

  return (
    <form
      className="decision-form"
      aria-label={`${action.label}操作`}
      onSubmit={async (e) => {
        e.preventDefault()
        if (action.needsReason && !note.trim()) {
          setError('请填写退回原因，说明需要修改的内容。')
          return
        }
        if (needsConfirmation && !allowIncomplete) {
          setError(`还有 ${unchecked} 项验收条件未完成，请先完成清单或勾选确认。`)
          return
        }
        await onSubmit(note.trim(), allowIncomplete)
      }}
    >
      <label className="field">
        <span>{noteLabel}<small>{action.needsReason ? '必填' : '选填'}</small></span>
        <textarea
          ref={noteRef}
          rows={3}
          maxLength={MAX_COMMENT_TEXT}
          placeholder={action.needsReason ? '说明未通过的原因和需要修改的内容…' : '补充检查范围、验证结果或交付说明…'}
          value={note}
          onChange={(e) => { setNote(e.target.value); setError('') }}
        />
      </label>
      {needsConfirmation && (
        <div className="acceptance-warning">
          <strong>还有 {unchecked} 项验收条件未完成</strong>
          <label>
            <input
              type="checkbox"
              checked={allowIncomplete}
              onChange={(e) => { setAllowIncomplete(e.target.checked); setError('') }}
            />
            我已确认未完成项，仍要验收通过
          </label>
        </div>
      )}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="decision-actions">
        <span>确认后移至「{STATUSES.find((s) => s.id === action.to)!.label}」，意见将保存到任务动态。</span>
        <div className="footer-actions">
          <button className="button secondary" type="button" onClick={onCancel}>取消</button>
          <button className={`button ${action.needsReason ? 'danger' : 'primary'}`} type="submit">
            {action.needsReason ? '确认退回' : `确认${action.label}`}
          </button>
        </div>
      </div>
    </form>
  )
}

function TaskDiscussion({ task, onComment }: { task: Task; onComment: (body: string) => Promise<boolean> }) {
  const [body, setBody] = useState('')
  const [error, setError] = useState('')
  const [commentsOnly, setCommentsOnly] = useState(false)
  const events = task.activity.filter((event) => !commentsOnly || event.kind === 'comment').slice().reverse()
  return (
    <section className="discussion-workspace" aria-label="评论与任务动态">
      <div className="detail-card">
        <form className="comment-composer" aria-label="发表评论" onSubmit={async (e) => {
          e.preventDefault()
          if (!body.trim()) { setError('评论不能为空，请填写内容。'); return }
          if (await onComment(body.trim())) { setBody(''); setError('') }
        }}>
          <label className="field">
            <span>发表评论或补充说明<small>{body.length.toLocaleString()}/{MAX_COMMENT_TEXT.toLocaleString()}</small></span>
            <textarea
              rows={3}
              maxLength={MAX_COMMENT_TEXT}
              placeholder="追加需求、记录进展，或留下交接说明…"
              value={body}
              onChange={(e) => { setBody(e.target.value); setError('') }}
            />
          </label>
          <div className="comment-composer-footer">
            <span>评论和操作记录随任务保存在本机台账</span>
            <button className="button primary compact-btn" type="submit"><Send size={13} />发表评论</button>
          </div>
          {error && <p className="form-error" role="alert">{error}</p>}
        </form>
      </div>

      <div className="detail-card">
        <div className="detail-card-header">
          <div className="detail-card-title">
            <MessageSquare size={15} />
            <h4>历史记录</h4>
            <span className="section-count-badge">{events.length}</span>
          </div>
          <div className="activity-filters" aria-label="动态筛选">
            <button type="button" aria-pressed={!commentsOnly} onClick={() => setCommentsOnly(false)}>全部动态</button>
            <button type="button" aria-pressed={commentsOnly} onClick={() => setCommentsOnly(true)}>仅评论</button>
          </div>
        </div>
        {events.length > 0 ? (
          <ol className="activity-list" aria-label={commentsOnly ? '任务评论' : '任务动态'}>
            {events.map((event) => (
              <li key={event.id} className={event.kind === 'comment' ? 'activity-comment' : ''}>
                <span className="activity-marker">{event.kind === 'comment' ? <MessageSquare size={12} /> : <Circle size={8} />}</span>
                <div className="activity-content">
                  <div className="activity-meta">
                    <strong>{ACTIVITY_LABELS[event.kind]}{event.source?.kind === 'agent' ? ` · Agent ${event.source.label}` : ' · 人工/历史'}</strong>
                    <time dateTime={new Date(event.createdAt).toISOString()} title={new Date(event.createdAt).toLocaleString('zh-CN')}>
                      {relativeTime(event.createdAt)}
                    </time>
                  </div>
                  <p>{event.text}</p>
                </div>
              </li>
            ))}
          </ol>
        ) : (
          <p className="detail-empty compact-empty">{commentsOnly ? '还没有评论，在上方留下第一条补充说明。' : '暂无历史记录，后续评论与操作将在这里显示。'}</p>
        )}
      </div>
    </section>
  )
}

type DetailTab = 'overview' | 'codex' | 'review' | 'discussion'

function TaskDetail({
  task,
  project,
  codexModels,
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
  project?: Project
  codexModels: CodexModel[]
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
  const [showDiff, setShowDiff] = useState(false)
  const [activeTab, setActiveTab] = useState<DetailTab>('overview')
  const [codexSummary, setCodexSummary] = useState<CodexStatusSummary>({ count: 0, hasPendingApproval: false })
  const [reviewSummary, setReviewSummary] = useState<ReviewStatusSummary>({ count: 0, running: false })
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
          : null

  const reviewBadge = reviewSummary.running
    ? { text: '审查中', tone: 'live' }
    : reviewSummary.latestVerdict === 'pass'
      ? { text: '通过', tone: 'pass' }
      : reviewSummary.latestVerdict === 'changes_requested' || reviewSummary.latestVerdict === 'failed'
        ? { text: '需修改', tone: 'warn' }
        : reviewSummary.count > 0
          ? { text: String(reviewSummary.count), tone: 'neutral' }
          : null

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
          <button type="button" className="button secondary compact-btn" disabled={unavailable} onClick={onEdit}>
            <Pencil size={13} />
            编辑
          </button>
          <button
            type="button"
            className="button secondary compact-btn detail-trash-header-btn"
            aria-label="移入垃圾箱"
            title="移入垃圾箱（可随时还原）"
            disabled={unavailable}
            onClick={onDelete}
          >
            <Trash2 size={13} />
            移入垃圾箱
          </button>
        </>
      }
      onClose={onClose}
      className="detail-modal"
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

      <div className="detail-workspace">
        {/* 左侧主区：按内容性质分 Tab 展示，避免所有面板堆成一长串 */}
        <div className="detail-main">
          <nav className="detail-tabs" role="tablist" aria-label="任务信息分类">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'overview'}
              className={`detail-tab ${activeTab === 'overview' ? 'is-active' : ''}`}
              onClick={() => setActiveTab('overview')}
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
              onClick={() => setActiveTab('codex')}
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
              onClick={() => setActiveTab('review')}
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
              onClick={() => setActiveTab('discussion')}
            >
              <MessageSquare size={14} />
              <span>评论与动态</span>
              {task.activity.length > 0 && <span className="tab-badge tone-neutral">{task.activity.length}</span>}
            </button>
          </nav>

          <div className="detail-tab-scroll">
            {/* Tab 1: 需求与验收（任务描述 + 验收清单 + 附件） */}
            {activeTab === 'overview' && (
              <div className="detail-tab-pane" role="tabpanel">
                <section className="detail-card" aria-label="任务描述">
                  <div className="detail-card-header">
                    <div className="detail-card-title">
                      <FileText size={15} />
                      <h4>任务描述</h4>
                    </div>
                    {!task.description && (
                      <button type="button" className="text-button inline-tool-btn" onClick={onEdit}>
                        <Pencil size={12} />补充描述
                      </button>
                    )}
                  </div>
                  <p className={`detail-description ${task.description ? '' : 'muted'}`}>
                    {task.description || '还没有填写任务描述，点击右上角「编辑」可补充背景与需求细节。'}
                  </p>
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
                      <button type="button" className="text-button inline-tool-btn" onClick={onEdit}>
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

                <div className="detail-card">
                  <Attachments value={task.attachments ?? []} taskId={task.id} />
                </div>
              </div>
            )}

            {/* Tab 2: Codex 执行（常驻挂载，切 Tab 不丢配置与实时状态） */}
            <div className="detail-tab-pane" role="tabpanel" hidden={activeTab !== 'codex'}>
              <CodexPanel
                key={task.id}
                task={task}
                project={project}
                initialModels={codexModels}
                onModelsLoaded={onModelsLoaded}
                onStatusSummary={handleCodexSummary}
              />
            </div>

            {/* Tab 3: 代码审查（常驻挂载，切 Tab 保留状态与实时徽标） */}
            <div className="detail-tab-pane" role="tabpanel" hidden={activeTab !== 'review'}>
              <ReviewPanel
                task={task}
                project={project}
                reworkCount={reworkCount}
                maxReworkCycles={maxReworkCycles}
                onOpenSupervisor={onOpenSupervisor}
                onRefreshSupervisor={onRefreshSupervisor}
                onStatusSummary={handleReviewSummary}
              />
            </div>

            {/* Tab 4: 评论与动态 */}
            {activeTab === 'discussion' && (
              <div className="detail-tab-pane" role="tabpanel">
                <TaskDiscussion task={task} onComment={onComment} />
              </div>
            )}
          </div>
        </div>

        {/* 右侧常驻侧栏：流转操作 + 任务属性 + 快捷工具 + 时间/删除 */}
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
                  onClick={() => setShowDiff(true)}
                >
                  <Code2 size={14} />查看项目 Git diff
                </button>
              )}
              {task.status !== 'done' && (
                <button type="button" className="button secondary full-width" onClick={() => onOpenSupervisor(task.id)}>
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
              onClick={onDelete}
            >
              <Trash2 size={13} />
              移入垃圾箱
            </button>
          </div>
        </aside>
      </div>

      {showDiff && project && (
        <Modal title="项目 Git diff" onClose={() => setShowDiff(false)} className="git-modal">
          <GitDiff project={project} taskId={task.id} />
        </Modal>
      )}
    </Modal>
  )
}

function ProjectForm({
  project,
  onClose,
  onSave,
  feedback,
}: {
  project?: Project
  onClose: () => void
  onSave: (name: string, path: string) => void
  feedback?: string
}) {
  const [name, setName] = useState(project?.name ?? '')
  const [path, setPath] = useState(project?.path ?? '')
  const [error, setError] = useState('')
  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (!name.trim()) {
      setError('请输入项目名称。')
      return
    }
    onSave(name.trim(), path.trim())
  }
  return (
    <Modal title={project ? '编辑项目' : '新建项目'} onClose={onClose} className="project-modal" feedback={feedback}>
      <form className="modal-form" onSubmit={submit}>
        <div className="modal-body">
          <p className="modal-intro">{project ? '修改仅影响新建、已保存和待办任务；已进入进行中及后续状态的任务保留原项目信息。' : '为同一目标下的任务，留一个专属空间。'}</p>
          <label className="field">
            <span>
              项目名称 <em>*</em>
            </span>
            <input
              autoFocus
              required
              maxLength={40}
              placeholder="例如：我的 Web 项目"
              value={name}
              onChange={(e) => {
                setName(e.target.value)
                setError('')
              }}
            />
          </label>
          <label className="field">
            <span>
              项目目录 <small>选填</small>
            </span>
            <input
              maxLength={1000}
              placeholder="例如：E:\projects\my-app"
              value={path}
              onChange={(e) => setPath(e.target.value)}
            />
            <span className="field-caption">Git diff 和 Codex 执行使用此目录，请填写 Git 工作区根目录。</span>
          </label>
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
        </div>
        <footer className="modal-footer">
          <button className="button secondary" type="button" onClick={onClose}>
            取消
          </button>
          <button className="button primary" type="submit">
            {project ? <Check size={16} /> : <Plus size={16} />}
            {project ? '保存修改' : '创建项目'}
          </button>
        </footer>
      </form>
    </Modal>
  )
}

function TaskCard({
  task,
  project,
  codexModels,
  queueInfo,
  nowTick,
  isDragging = false,
  onOpen,
  onDrag,
  onTrash,
}: {
  task: Task
  project?: Project
  codexModels: CodexModel[]
  queueInfo?: CodexQueueSnapshot['queuedRuns'][number]
  nowTick: number
  isDragging?: boolean
  onOpen: () => void
  onDrag: (id: string | null) => void
  onTrash: () => void
}) {
  const checked = task.checklist.filter((item) => item.checked).length
  const totalChecklist = task.checklist.length
  const attachmentCount = task.attachments?.length ?? 0
  const commentCount = task.activity.filter((event) => event.kind === 'comment').length
  const summaryLine = task.description.trim()
  const checklistPending = (task.status === 'in_review' || task.status === 'in_acceptance') && checked < totalChecklist
  const checklistDone = totalChecklist > 0 && checked === totalChecklist

  return (
    <article
      className={`task-card ${task.status === 'done' ? 'completed-card' : ''} ${task.urgency === 'urgent' && task.status !== 'done' ? 'urgent-card' : ''} ${isDragging ? 'is-dragging' : ''}`}
      tabIndex={0}
      role="button"
      aria-label={`查看任务 ${task.id} ${task.title}`}
      draggable
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onOpen()
        }
      }}
      onDragStart={(e) => {
        e.dataTransfer.setData(DRAG_TYPE, task.id)
        e.dataTransfer.effectAllowed = 'move'
        onDrag(task.id)
      }}
      onDragEnd={() => onDrag(null)}
    >
      <div className="card-top">
        <span className="task-id">{task.id}</span>
        <UrgencyMark value={task.urgency} />
        <button
          type="button"
          className="icon-button card-trash-btn"
          aria-label={`将 ${task.id} 移入垃圾箱`}
          title="移入垃圾箱（可随时还原）"
          draggable={false}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation()
            onTrash()
          }}
        >
          <Trash2 size={13} />
        </button>
        <GripVertical className="drag-handle" size={14} />
      </div>

      <h3>{task.title}</h3>

      {summaryLine && <p className="card-description">{summaryLine}</p>}

      <div className="card-meta-row">
        <ProjectDot project={project} />
        {totalChecklist > 0 && (
          <span className={`card-chip ${checklistPending ? 'is-warn' : checklistDone ? 'is-done' : ''}`} title="验收清单进度">
            <ListChecks size={11} />
            {checked}/{totalChecklist}
          </span>
        )}
        {attachmentCount > 0 && (
          <span className="card-chip" title={`${attachmentCount} 个附件`}>
            <Paperclip size={11} />
            {attachmentCount}
          </span>
        )}
        {commentCount > 0 && (
          <span className="card-chip" title={`${commentCount} 条评论`}>
            <MessageSquare size={11} />
            {commentCount}
          </span>
        )}
      </div>

      {queueInfo && (
        <span className="card-queue-badge" title={queueInfo.reason}>
          <Clock3 size={11} />排队第 {queueInfo.position} 位{queueInfo.earliestStartAt ? ` · ${formatCooldown(queueInfo.earliestStartAt, nowTick)}` : ''}
        </span>
      )}

      <div className="card-footer">
        <span className="card-model" title={modelLabel(task.modelId, codexModels)}>
          <Sparkles size={11} />
          <span>{modelLabel(task.modelId, codexModels)}</span>
        </span>
        <span className="card-age">
          {task.status === 'done' ? <CheckCheck size={12} /> : <Clock3 size={11} />}
          {relativeTime(task.updatedAt)}
        </span>
      </div>
    </article>
  )
}

function TrashView({
  tasks,
  projects,
  codexModels,
  disabled,
  onBack,
  onRestore,
  onPurge,
  onEmpty,
}: {
  tasks: TrashedTask[]
  projects: Project[]
  codexModels: CodexModel[]
  disabled: boolean
  onBack: () => void
  onRestore: (id: string) => void
  onPurge: (id: string) => void
  onEmpty: () => void
}) {
  const [trashQuery, setTrashQuery] = useState('')
  const [trashProject, setTrashProject] = useState('all')
  const [confirmPurgeId, setConfirmPurgeId] = useState<string | null>(null)
  const [confirmEmpty, setConfirmEmpty] = useState(false)

  useEffect(() => {
    if (confirmPurgeId && !tasks.some((t) => t.id === confirmPurgeId)) setConfirmPurgeId(null)
    if (tasks.length === 0) setConfirmEmpty(false)
  }, [tasks, confirmPurgeId])

  const needle = trashQuery.trim().toLowerCase()
  const visible = tasks
    .filter((t) =>
      (trashProject === 'all' || t.projectId === trashProject) &&
      (!needle || `${t.id} ${t.title} ${t.description}`.toLowerCase().includes(needle)),
    )
    .slice()
    .sort((a, b) => b.trashedAt - a.trashedAt)
  const hasFilters = Boolean(needle || trashProject !== 'all')

  return (
    <div className="trash-workspace">
      <section className="workspace-header trash-header" aria-label="垃圾箱概览">
        <div className="workspace-title-group">
          <div className="workspace-title-line">
            <span className="trash-title-icon"><Trash2 size={17} /></span>
            <h1>垃圾箱</h1>
            <span className="title-badge">{tasks.length}</span>
          </div>
          <p className="trash-subtitle">
            移入垃圾箱的任务不计入看板统计与并发名额，也不会被主管助手或 Agent 操作；需要时可随时还原，或彻底删除释放空间。
          </p>
        </div>

        <div className="workspace-header-right trash-header-actions">
          <button type="button" className="button secondary compact-btn" onClick={onBack}>
            <ArrowLeft size={14} />
            返回看板
          </button>
          {tasks.length > 0 && (
            confirmEmpty ? (
              <div className="trash-inline-confirm" role="alert">
                <span>永久清空全部 {tasks.length} 项？</span>
                <button type="button" className="button secondary compact-btn" onClick={() => setConfirmEmpty(false)}>取消</button>
                <button
                  type="button"
                  className="button danger compact-btn"
                  disabled={disabled}
                  onClick={() => {
                    setConfirmEmpty(false)
                    onEmpty()
                  }}
                >
                  确认清空
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="button danger-soft compact-btn"
                disabled={disabled}
                onClick={() => {
                  setConfirmPurgeId(null)
                  setConfirmEmpty(true)
                }}
              >
                <Trash2 size={14} />
                清空垃圾箱
              </button>
            )
          )}
        </div>
      </section>

      <section className="board-panel trash-panel" aria-label="垃圾箱任务列表">
        {tasks.length > 0 && (
          <div className="board-toolbar trash-toolbar">
            <div className="toolbar-left">
              <div className="search-box">
                <Search size={14} />
                <input
                  aria-label="搜索垃圾箱任务"
                  placeholder="搜索已删除的任务…"
                  value={trashQuery}
                  onChange={(e) => setTrashQuery(e.target.value)}
                />
                {trashQuery && (
                  <button type="button" className="icon-button" aria-label="清空搜索" onClick={() => setTrashQuery('')}>
                    <X size={13} />
                  </button>
                )}
              </div>
              {hasFilters && (
                <div className="filter-summary">
                  <span>匹配 {visible.length} 项</span>
                  <button
                    type="button"
                    className="text-button filter-reset-btn"
                    onClick={() => { setTrashQuery(''); setTrashProject('all') }}
                  >
                    <X size={12} />重置
                  </button>
                </div>
              )}
            </div>

            <div className="toolbar-actions">
              <label className="toolbar-select project-filter-select">
                <Folder size={13} />
                <select
                  aria-label="按项目筛选垃圾箱"
                  value={trashProject}
                  onChange={(e) => setTrashProject(e.target.value)}
                >
                  <option value="all">全部项目</option>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>{p.name}</option>
                  ))}
                </select>
                <ChevronDown size={12} />
              </label>
            </div>
          </div>
        )}

        {visible.length > 0 ? (
          <ul className="trash-list">
            {visible.map((task) => {
              const status = STATUSES.find((s) => s.id === task.status)!
              const StatusIcon = STATUS_ICONS[task.status]
              const project = taskProject(task, projects)
              const checked = task.checklist.filter((item) => item.checked).length
              const attachmentCount = task.attachments?.length ?? 0
              const confirming = confirmPurgeId === task.id

              return (
                <li key={task.id} className="trash-item">
                  <div className="trash-item-main">
                    <div className="trash-item-head">
                      <span className="task-id-chip">{task.id}</span>
                      <span className="status-pill" style={{ color: status.color }} title={`原所在队列：${status.label}`}>
                        <StatusIcon size={12} />
                        原状态 · {status.label}
                      </span>
                      <UrgencyMark value={task.urgency} />
                      <ProjectDot project={project} />
                    </div>
                    <h3 className="trash-item-title">{task.title}</h3>
                    {task.description.trim() && (
                      <p className="trash-item-desc">{task.description.trim()}</p>
                    )}
                    <div className="trash-item-meta">
                      <span title={new Date(task.trashedAt).toLocaleString('zh-CN')}>
                        <Trash2 size={11} />
                        移入于 {relativeTime(task.trashedAt)}
                      </span>
                      <span>
                        <Sparkles size={11} />
                        {modelLabel(task.modelId, codexModels)}
                      </span>
                      {task.checklist.length > 0 && (
                        <span>
                          <ListChecks size={11} />
                          验收 {checked}/{task.checklist.length}
                        </span>
                      )}
                      {attachmentCount > 0 && (
                        <span>
                          <Paperclip size={11} />
                          {attachmentCount} 个附件
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="trash-item-actions">
                    {confirming ? (
                      <div className="trash-inline-confirm" role="alert">
                        <span>永久删除后无法恢复</span>
                        <button type="button" className="button secondary compact-btn" onClick={() => setConfirmPurgeId(null)}>取消</button>
                        <button
                          type="button"
                          className="button danger compact-btn"
                          disabled={disabled}
                          onClick={() => {
                            setConfirmPurgeId(null)
                            onPurge(task.id)
                          }}
                        >
                          确认删除
                        </button>
                      </div>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="button secondary compact-btn trash-restore-btn"
                          disabled={disabled}
                          onClick={() => onRestore(task.id)}
                        >
                          <RotateCcw size={13} />
                          还原任务
                        </button>
                        <button
                          type="button"
                          className="button danger-ghost compact-btn"
                          disabled={disabled}
                          onClick={() => {
                            setConfirmEmpty(false)
                            setConfirmPurgeId(task.id)
                          }}
                        >
                          <Trash2 size={13} />
                          彻底删除
                        </button>
                      </>
                    )}
                  </div>
                </li>
              )
            })}
          </ul>
        ) : (
          <div className="trash-empty">
            <div className="trash-empty-icon">
              <Trash2 size={28} />
            </div>
            <strong>{hasFilters ? '没有找到匹配的已删任务' : '垃圾箱是空的'}</strong>
            <p>
              {hasFilters
                ? '尝试调整搜索关键词或项目筛选条件。'
                : '想移除不需要的任务时，可以直接拖动卡片到底部悬浮垃圾箱，或点击卡片/列表右侧的垃圾箱按钮。'}
            </p>
            {hasFilters ? (
              <button
                type="button"
                className="button secondary compact-btn"
                onClick={() => { setTrashQuery(''); setTrashProject('all') }}
              >
                清除筛选
              </button>
            ) : (
              <button type="button" className="button primary compact-btn" onClick={onBack}>
                <ArrowLeft size={14} />
                回到任务看板
              </button>
            )}
          </div>
        )}
      </section>
    </div>
  )
}

export function App() {
  const [initial] = useState(loadBoard)
  const [data, setData] = useState<BoardData>(() => ({ ...initial.data, tasks: [], nextNumber: 1 }))
  const dataRef = useRef(data)
  dataRef.current = data
  const [connected, setConnected] = useState(false)
  const [serviceError, setServiceError] = useState('正在连接本地台账…')
  const [hasLegacyData] = useState(() => {
    try { return localStorage.getItem('kanban-web-board-v1') !== null } catch { return false }
  })
  const writing = useRef(false)
  const uncertainWrite = useRef(false)
  const [saving, setSaving] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const [section, setSection] = useState<'tasks' | 'trash'>('tasks')
  const [projectId, setProjectId] = useState('all')
  const [urgency, setUrgency] = useState<'all' | Urgency>('all')
  const [query, setQuery] = useState('')
  const [sort, setSort] = useState<Sort>('created')
  const [view, setView] = useState<View>('board')
  const [form, setForm] = useState<{ task?: Task; status: Status } | null>(null)
  const [detailId, setDetailId] = useState<string | null>(null)
  const [decision, setDecision] = useState<{ taskId: string; kind: TaskDecision } | null>(null)
  const [projectForm, setProjectForm] = useState<{ project?: Project } | null>(null)
  const [agentSettings, setAgentSettings] = useState(false)
  const [browserSettings, setBrowserSettings] = useState(false)
  const [supervisorOpen, setSupervisorOpen] = useState(false)
  const [supervisorPromptOpen, setSupervisorPromptOpen] = useState(false)
  const [supervisorFocusTaskId, setSupervisorFocusTaskId] = useState<string | undefined>(undefined)
  const [supervisorState, setSupervisorState] = useState<SupervisorState | null>(null)
  const [queueStatus, setQueueStatus] = useState<CodexQueueSnapshot | null>(null)
  const [nowTick, setNowTick] = useState(() => Date.now())
  const [codexModels, setCodexModels] = useState<CodexModel[]>([])
  const [modelsLoading, setModelsLoading] = useState(false)
  const [modelsError, setModelsError] = useState('')
  const [pairingPrompt, setPairingPrompt] = useState<{ status: PairingKeyStatus; dismissed: boolean } | null>(null)
  const pairingModalOpen = Boolean(pairingPrompt && !pairingPrompt.dismissed && !browserSettings)
  const pairingOpenRef = useRef(false)
  pairingOpenRef.current = pairingModalOpen
  const syncNowRef = useRef<() => Promise<void>>(async () => {})
  const [dragId, setDragId] = useState<string | null>(null)
  const [dropStatus, setDropStatus] = useState<Status | null>(null)
  const [dropTrash, setDropTrash] = useState(false)
  const [toast, setToast] = useState<{ text: string; error?: boolean; action?: { label: string; onClick: () => void } } | null>(null)
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const searchRef = useRef<HTMLInputElement>(null)
  const trashedTasks = data.trashedTasks ?? []
  const activeProject = data.projects.find((p) => p.id === projectId)
  const liveDetail = data.tasks.find((t) => t.id === detailId)
  const detailSnapshot = useRef<Task | undefined>(undefined)
  if (liveDetail) detailSnapshot.current = liveDetail
  const detail = liveDetail ?? (detailSnapshot.current?.id === detailId ? detailSnapshot.current : undefined)
  const projectTasks = data.tasks.filter((t) => projectId === 'all' || t.projectId === projectId)
  const done = projectTasks.filter((t) => t.status === 'done').length
  const active = projectTasks.filter((t) => t.status === 'in_progress').length
  const reviewing = projectTasks.filter(
    (t) => t.status === 'in_review' || t.status === 'in_acceptance',
  ).length
  const needle = query.trim().toLowerCase()
  const ranks: Record<Urgency, number> = { urgent: 0, normal: 1, relaxed: 2 }
  const filtered = projectTasks
    .filter(
      (t) =>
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
    let active = true
    const sync = async (force = false) => {
      if (writing.current) return
      if (!force && pairingOpenRef.current) return
      try {
        const next = await boardRequest()
        if (active && !writing.current) {
          setData((current) => (next.revision ?? 0) >= (current.revision ?? -1) ? next : current)
          setConnected(!uncertainWrite.current)
          setPairingPrompt(null)
          if (!uncertainWrite.current) setServiceError('')
        }
      } catch (error) {
        if (!active) return
        setConnected(false)
        if (error instanceof BoardRequestError && error.status === 401) {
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
    const timer = setInterval(() => { void sync(false) }, 2000)
    return () => { active = false; clearInterval(timer) }
  }, [])
  const handlePaired = () => {
    setPairingPrompt(null)
    setBrowserSettings(false)
    setServiceError('')
    setToast({ text: '浏览器配对成功，已记住当前浏览器' })
    void syncNowRef.current()
  }
  const loadCodexModels = async (options: { projectId?: string; refresh?: boolean } = {}) => {
    setModelsLoading(true)
    if (options.refresh) setModelsError('')
    try {
      const params = new URLSearchParams()
      if (options.projectId) params.set('projectId', options.projectId)
      if (options.refresh) params.set('refresh', '1')
      const suffix = params.toString()
      const value = await serviceRequest(`/api/codex/models${suffix ? `?${suffix}` : ''}`) as { models: CodexModel[] }
      setCodexModels(value.models)
      setModelsError('')
    } catch (error) {
      setModelsError(error instanceof Error ? error.message : '无法读取本机 Codex 模型列表。')
    } finally {
      setModelsLoading(false)
    }
  }
  const refreshSupervisor = async () => {
    try {
      const next = await serviceRequest('/api/supervisor') as SupervisorState
      setSupervisorState(next)
    } catch { /* 静默跳过背景轮询错误，避免打断看板操作。 */ }
  }
  const openSupervisorForTask = (taskId?: string) => {
    setDetailId(null)
    setDecision(null)
    setSupervisorFocusTaskId(taskId)
    setSupervisorOpen(true)
    void refreshSupervisor()
  }
  useEffect(() => {
    if (!connected) return
    void loadCodexModels()
  }, [connected])
  useEffect(() => {
    if (!connected) return
    let active = true
    const syncSupervisor = () => {
      void serviceRequest('/api/supervisor')
        .then((next) => { if (active) setSupervisorState(next as SupervisorState) })
        .catch(() => {})
    }
    syncSupervisor()
    const timer = setInterval(syncSupervisor, supervisorOpen || supervisorState?.busy ? 2000 : 4000)
    return () => { active = false; clearInterval(timer) }
  }, [connected, supervisorOpen, supervisorState?.busy])
  useEffect(() => {
    if (!connected) return
    let active = true
    const syncQueue = () => {
      void serviceRequest('/api/codex/queue')
        .then((next) => { if (active) setQueueStatus(next as CodexQueueSnapshot) })
        .catch(() => {})
    }
    syncQueue()
    const timer = setInterval(syncQueue, 2000)
    return () => { active = false; clearInterval(timer) }
  }, [connected])
  useEffect(() => {
    if (!queueStatus || (queueStatus.coolingSlots.length === 0 && !queueStatus.queuedRuns.some((entry) => entry.earliestStartAt))) return
    const timer = setInterval(() => setNowTick(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [queueStatus])
  useEffect(() => {
    if (!toast || toast.error) return
    const timer = setTimeout(() => setToast(null), toast.action ? 7_000 : 3_500)
    return () => clearTimeout(timer)
  }, [toast])

  useEffect(() => {
    if (form || detailId || projectForm) {
      setToast((current) => (current?.error ? null : current))
    }
  }, [form, detailId, projectForm])

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (form || detailId || projectForm || agentSettings || browserSettings || pairingModalOpen || supervisorOpen) return
      const target = e.target as HTMLElement
      if (target.closest('input, textarea, select, [contenteditable="true"]')) return
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        searchRef.current?.focus()
      }
      if (e.key.toLowerCase() === 'n' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault()
        setForm({ status: 'todo' })
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [form, detailId, projectForm, agentSettings, browserSettings, pairingModalOpen, supervisorOpen])

  const restart = async () => {
    if (!connected || saving || writing.current) return
    writing.current = true; setSaving(true); setRestarting(true)
    try { await restartService(); location.reload() }
    catch (error) { setToast({ text: error instanceof Error ? error.message : '重启失败，请查看服务终端。', error: true }) }
    finally { writing.current = false; setSaving(false); setRestarting(false) }
  }

  const commit = async (
    next: BoardData,
    message: string,
    importing = false,
    toastAction?: { label: string; onClick: () => void },
  ): Promise<boolean> => {
    if (!connected || writing.current) {
      setToast({ text: writing.current ? '正在保存，请稍候。' : '本地服务未连接，修改尚未保存。', error: true })
      return false
    }
    writing.current = true
    setSaving(true)
    const operationId = crypto.randomUUID()
    try {
      const saved = await boardRequest(importing ? '/api/import' : '/api/board', { expectedRevision: dataRef.current.revision ?? 0, board: next, operationId })
      dataRef.current = saved
      setData(saved)
      setToast({ text: message, action: toastAction })
      return true
    } catch (error) {
      try {
        const current = await boardRequest()
        dataRef.current = current
        setData(current)
        if (current.operations?.includes(operationId)) {
          setToast({ text: message, action: toastAction })
          return true
        }
      } catch { /* 回执未知时保留草稿，暂停写入，防止重复建卡或追加评论。 */ }
      if (!(error instanceof BoardRequestError) || error.status >= 500) {
        uncertainWrite.current = true
        setConnected(false)
        const message = '保存结果未确认。请刷新页面核对最新台账后再操作，避免重复提交。'
        setServiceError(message)
        setToast({ text: message, error: true })
      } else setToast({ text: error.message, error: true })
      return false
    } finally {
      writing.current = false
      setSaving(false)
    }
  }

  const requestDecision = (task: Task, kind: TaskDecision) => {
    const action = TASK_DECISIONS[kind]
    if (task.status !== action.from) {
      setToast({ text: `请先将任务移至「${STATUSES.find((s) => s.id === action.from)!.label}」再${action.label}。`, error: true })
      return
    }
    setDetailId(task.id)
    setDecision({ taskId: task.id, kind })
  }

  const moveTask = async (id: string, status: Status) => {
    const task = data.tasks.find((t) => t.id === id)
    if (!task || task.status === status) return
    // 拖放与下拉选择同样进入审查/验收确认，不能绕过意见和清单提示。
    if (status === 'done') { requestDecision(task, 'acceptance_pass'); return }
    if (status === 'in_acceptance') { requestDecision(task, 'review_pass'); return }
    if (status === 'todo' && task.status === 'in_review') { requestDecision(task, 'review_reject'); return }
    if (status === 'todo' && task.status === 'in_acceptance') { requestDecision(task, 'acceptance_reject'); return }
    if (task.status === 'in_review' || task.status === 'in_acceptance') {
      setToast({ text: '待审查和待验收的任务，请通过「通过」或「退回修改（回待办排队）」操作流转。', error: true })
      return
    }
    const fromLabel = STATUSES.find((s) => s.id === task.status)!.label
    const toLabel = STATUSES.find((s) => s.id === status)!.label
    const next = taskWithActivity({ ...task, status }, 'status', `任务从「${fromLabel}」移至「${toLabel}」。`)
    if (await commit(
      { ...data, tasks: data.tasks.map((t) => t.id === id ? next : t) },
      `已移至「${STATUSES.find((s) => s.id === status)!.label}」`,
    )) setDecision(null)
  }

  const decideTask = async (id: string, kind: TaskDecision, note: string, allowIncomplete: boolean): Promise<boolean> => {
    const task = data.tasks.find((t) => t.id === id)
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
    const text = `${action.label}，移至「${target}」。${note.trim() ? `\n${note.trim()}` : ''}${kind === 'acceptance_pass' && unchecked > 0 ? `\n人工确认：仍有 ${unchecked} 项验收条件未完成。` : ''}`
    const next = taskWithActivity({ ...task, status: action.to }, action.from === 'in_review' ? 'review' : 'acceptance', text)
    if (!await commit({ ...data, tasks: data.tasks.map((t) => t.id === id ? next : t) }, `${action.label}，已移至「${target}」`)) return false
    setDecision(null)
    return true
  }

  const toggleChecklist = (id: string, itemId: string) => {
    const task = data.tasks.find((t) => t.id === id)
    const item = task?.checklist.find((entry) => entry.id === itemId)
    if (!task || !item) return
    const next = taskWithActivity({
      ...task,
      checklist: task.checklist.map((entry) => entry.id === itemId ? { ...entry, checked: !entry.checked } : entry),
    }, 'checklist', `${item.checked ? '取消勾选' : '完成验收条件'}：${item.text}`)
    commit({ ...data, tasks: data.tasks.map((t) => t.id === id ? next : t) }, '验收清单已保存')
  }

  const addComment = async (id: string, body: string): Promise<boolean> => {
    const task = data.tasks.find((t) => t.id === id)
    if (!task || !body.trim() || body.length > MAX_COMMENT_TEXT) return false
    const next = taskWithActivity(task, 'comment', body.trim())
    return commit({ ...data, tasks: data.tasks.map((t) => t.id === id ? next : t) }, '评论已保存')
  }

  const saveTask = async (draft: TaskDraft, status: Status) => {
    if (!data.projects.some((p) => p.id === draft.projectId)) return
    const now = Date.now()
    if (form?.task) {
      if (data.tasks.find((t) => t.id === form.task!.id)?.version !== form.task.version) {
        setToast({ text: '任务在编辑期间已更新，请保留输入并重新打开最新任务后修改。', error: true })
        return
      }
      const next = {
        ...data,
        tasks: data.tasks.map((t) => (t.id === form.task!.id
          ? taskWithActivity({ ...t, ...draft }, 'updated', '保存了任务内容与验收清单。', now) : t)),
      }
      if (await commit(next, '任务修改已保存')) setForm(null)
    } else {
      // ID 分配时避开已有记录与垃圾箱任务，确保删除、还原与重新创建不会误关联任务。
      let number = data.nextNumber
      while (hasTaskId(data, `KB-${String(number).padStart(3, '0')}`)) number++
      const task = taskWithActivity({
        ...draft,
        id: `KB-${String(number).padStart(3, '0')}`,
        status,
        createdAt: now,
        updatedAt: now,
        activity: [],
      }, 'created', `创建任务，进入「${STATUSES.find((s) => s.id === status)!.label}」。`, now)
      if (
        await commit(
          { ...data, tasks: [task, ...data.tasks], nextNumber: number + 1 },
          status === 'saved' ? '任务已保存，稍后再安排' : '任务已创建',
        )
      ) {
        setForm(null)
        setSection('tasks')
        setQuery('')
        setUrgency('all')
        if (projectId !== 'all' && projectId !== task.projectId) setProjectId(task.projectId)
      }
    }
  }

  const restoreTask = async (id: string): Promise<boolean> => {
    const current = dataRef.current
    const target = (current.trashedTasks ?? []).find((t) => t.id === id)
    if (!target) {
      setToast({ text: '该任务已不在垃圾箱中。', error: true })
      return false
    }
    const now = Date.now()
    const currentInProgress = current.tasks.filter((t) => t.status === 'in_progress').length
    const fallbackToTodo = target.status === 'in_progress' && currentInProgress >= MAX_IN_PROGRESS_TASKS
    const restoredStatus: Status = fallbackToTodo ? 'todo' : target.status
    const statusLabel = STATUSES.find((s) => s.id === restoredStatus)!.label
    const { trashedAt: _trashedAt, ...baseTask } = target
    const restored = taskWithActivity(
      { ...baseTask, status: restoredStatus },
      'status',
      fallbackToTodo
        ? `从垃圾箱还原（进行中并发已满，已恢复至「${statusLabel}」）。`
        : `从垃圾箱还原，恢复至「${statusLabel}」。`,
      now,
    )
    const remainingTrash = (current.trashedTasks ?? []).filter((t) => t.id !== id)
    return commit(
      { ...current, tasks: [restored, ...current.tasks], trashedTasks: remainingTrash },
      fallbackToTodo
        ? `已还原 ${target.id} 至「${statusLabel}」（进行中并发已满）`
        : `已还原 ${target.id} 至「${statusLabel}」`,
    )
  }

  const trashTask = async (id: string): Promise<boolean> => {
    const current = dataRef.current
    const task = current.tasks.find((t) => t.id === id)
    if (!task) return false
    const now = Date.now()
    const trashed: TrashedTask = {
      ...taskWithActivity(task, 'status', '任务已移入垃圾箱。', now),
      trashedAt: now,
    }
    const ok = await commit(
      {
        ...current,
        tasks: current.tasks.filter((t) => t.id !== id),
        trashedTasks: [trashed, ...(current.trashedTasks ?? [])],
      },
      `已将 ${task.id} 移入垃圾箱`,
      false,
      { label: '撤销', onClick: () => { void restoreTask(id) } },
    )
    if (ok) {
      if (detailId === id) {
        setDetailId(null)
        setDecision(null)
      }
      if (form?.task?.id === id) setForm(null)
    }
    return ok
  }

  const purgeTask = async (id: string): Promise<boolean> => {
    const current = dataRef.current
    if (!(current.trashedTasks ?? []).some((t) => t.id === id)) return false
    return commit(
      { ...current, trashedTasks: (current.trashedTasks ?? []).filter((t) => t.id !== id) },
      `已永久删除 ${id}`,
    )
  }

  const emptyTrash = async (): Promise<boolean> => {
    const current = dataRef.current
    const count = current.trashedTasks?.length ?? 0
    if (count === 0) return false
    return commit(
      { ...current, trashedTasks: [] },
      `已清空垃圾箱（永久删除 ${count} 项任务）`,
    )
  }

  const selectProject = (id: string) => {
    setSection('tasks')
    setProjectId(id)
    setSidebarOpen(false)
  }
  const openTrash = () => {
    setSection('trash')
    setSidebarOpen(false)
  }
  const resetFilters = () => {
    setQuery('')
    setUrgency('all')
  }
  const hasFilters = Boolean(needle || urgency !== 'all')
  const completionPct = projectTasks.length ? Math.round((done / projectTasks.length) * 100) : 0

  return (
    <SavingContext.Provider value={saving}>
    <div className={`app-shell ${sidebarCollapsed ? 'sidebar-collapsed' : ''}`}>
      {sidebarOpen && (
        <button className="sidebar-scrim" aria-label="关闭导航" onClick={() => setSidebarOpen(false)} />
      )}
      <aside id="workspace-sidebar" className={`sidebar ${sidebarOpen ? 'sidebar-open' : ''}`}>
        <div className="sidebar-brand-row">
          <a
            className="brand"
            href="#"
            onClick={(e) => {
              e.preventDefault()
              selectProject('all')
              resetFilters()
            }}
          >
            <span className="brand-mark">
              <i />
              <i />
              <i />
            </span>
            <span>
              kanban<span className="brand-period">.</span>
            </span>
          </a>
          <button
            type="button"
            className="icon-button mobile-close-nav"
            aria-label="关闭导航"
            onClick={() => setSidebarOpen(false)}
          >
            <X size={16} />
          </button>
        </div>

        <div className="sidebar-scroll">
          <div className="sidebar-section-label">视图</div>
          <nav aria-label="工作台导航">
            <button
              className={`nav-item ${section === 'tasks' && projectId === 'all' ? 'active' : ''}`}
              onClick={() => selectProject('all')}
            >
              <LayoutGrid size={15} />
              <span>全部任务</span>
              <span className="nav-count">{data.tasks.length}</span>
            </button>
            <button
              className={`nav-item trash-nav-item ${section === 'trash' ? 'active' : ''} ${dragId && dropTrash ? 'drop-active' : ''}`}
              onClick={openTrash}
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
              <Trash2 size={15} />
              <span>垃圾箱</span>
              <span className={`nav-count ${trashedTasks.length > 0 ? 'has-trash' : ''}`}>{trashedTasks.length}</span>
            </button>
          </nav>

          <div className="sidebar-section-label project-section-label">
            <span>项目</span>
            <button className="icon-button" aria-label="新建项目" title="新建项目" onClick={() => setProjectForm({})}>
              <Plus size={14} />
            </button>
          </div>
          <nav className="project-nav" aria-label="项目列表">
            {data.projects.map((p) => {
              const count = data.tasks.filter((t) => t.projectId === p.id).length
              return (
                <div key={p.id} className={`project-nav-row ${section === 'tasks' && p.id === projectId ? 'active' : ''}`}>
                  <button
                    className={`nav-item project-nav-item ${section === 'tasks' && p.id === projectId ? 'active' : ''}`}
                    onClick={() => selectProject(p.id)}
                  >
                    <span className="project-dot-mark" style={{ backgroundColor: p.color }} />
                    <span className="nav-project-name" title={p.name}>{p.name}</span>
                    <span className="nav-count">{count}</span>
                  </button>
                  <button
                    type="button"
                    className="icon-button project-edit-trigger"
                    aria-label={`编辑项目 ${p.name}`}
                    title={`编辑项目 ${p.name}`}
                    disabled={!connected || saving}
                    onClick={() => setProjectForm({ project: p })}
                  >
                    <Pencil size={12} />
                  </button>
                </div>
              )
            })}
            <button className="nav-item add-project" onClick={() => setProjectForm({})}>
              <Plus size={15} />
              <span>新建项目</span>
            </button>
          </nav>
        </div>

        <div className="sidebar-bottom">
          <div className={`sidebar-sync-card ${connected ? 'is-connected' : 'is-offline'}`}>
            <div className="sidebar-sync-row">
              <span className="sync-dot" />
              <strong>{connected ? '本机台账已同步' : '等待本地服务连接'}</strong>
            </div>
            <div className="sidebar-sync-meta">
              <span><HardDrive size={11} />每 2 秒自动同步</span>
              <span>并发 {active}/{MAX_IN_PROGRESS_TASKS}</span>
            </div>
          </div>
        </div>
      </aside>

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
              onClick={() => {
                selectProject('all')
                resetFilters()
              }}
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
              codexModels={codexModels}
              disabled={!connected || saving}
              onBack={() => setSection('tasks')}
              onRestore={(id) => { void restoreTask(id) }}
              onPurge={(id) => { void purgeTask(id) }}
              onEmpty={() => { void emptyTrash() }}
            />
          ) : (
          <>
          {/* 紧凑一体式工作区标题与核心指标条 */}
          <section className="workspace-header" aria-label="工作区概览">
            <div className="workspace-title-group">
              <div className="workspace-title-line">
                {activeProject && <span className="workspace-project-dot" style={{ backgroundColor: activeProject.color }} />}
                <h1>{activeProject?.name ?? '全部任务'}</h1>
                <span className="title-badge">{projectTasks.length}</span>
                {activeProject && (
                  <button
                    type="button"
                    className="text-button workspace-edit-project"
                    disabled={!connected || saving}
                    onClick={() => setProjectForm({ project: activeProject })}
                  >
                    <Pencil size={12} />编辑项目
                  </button>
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

              <button className="button primary new-task-button" onClick={() => setForm({ status: 'todo' })}>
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
                  <button
                    aria-pressed={view === 'board'}
                    className={view === 'board' ? 'selected' : ''}
                    onClick={() => setView('board')}
                  >
                    <Columns3 size={14} />
                    看板
                  </button>
                  <button
                    aria-pressed={view === 'list'}
                    className={view === 'list' ? 'selected' : ''}
                    onClick={() => setView('list')}
                  >
                    <List size={15} />
                    列表
                  </button>
                </div>

                <div className="urgency-filter-pills" role="group" aria-label="按紧急程度筛选">
                  <button
                    type="button"
                    aria-pressed={urgency === 'all'}
                    className={urgency === 'all' ? 'is-active' : ''}
                    onClick={() => setUrgency('all')}
                  >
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
                  <select
                    aria-label="筛选项目"
                    value={projectId}
                    onChange={(e) => setProjectId(e.target.value)}
                  >
                    <option value="all">全部项目</option>
                    {data.projects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                  <ChevronDown size={12} />
                </label>

                <label className="toolbar-select sort-select">
                  <ArrowDownWideNarrow size={14} />
                  <select aria-label="任务排序" value={sort} onChange={(e) => setSort(e.target.value as Sort)}>
                    <option value="created">创建时间</option>
                    <option value="updated">最近更新</option>
                    <option value="urgency">紧急优先</option>
                  </select>
                  <ChevronDown size={12} />
                </label>

                <button
                  type="button"
                  className={`toolbar-trash-btn ${trashedTasks.length > 0 ? 'has-items' : ''}`}
                  aria-label={`打开垃圾箱（${trashedTasks.length} 项任务）`}
                  title="打开垃圾箱"
                  onClick={openTrash}
                >
                  <Trash2 size={13} />
                  <span>垃圾箱</span>
                  {trashedTasks.length > 0 && <span className="toolbar-trash-badge">{trashedTasks.length}</span>}
                </button>
              </div>
            </div>

            {queueStatus && (queueStatus.queuedRuns.length > 0 || queueStatus.coolingSlots.length > 0) && (
              <div className="execution-queue-bar" role="status">
                <span className="queue-bar-stat">
                  <Clock3 size={13} />
                  进行中并发：{queueStatus.inProgressCount}/{queueStatus.maxConcurrent}
                </span>
                {queueStatus.coolingSlots.length > 0 && queueStatus.nextReadyAt && (
                  <span className="queue-bar-cooldown">
                    间隔冷却中（{queueStatus.coolingSlots.length} 个空位）：预计 <strong>{formatCooldown(queueStatus.nextReadyAt, nowTick)}</strong> 后可启动下一任务
                  </span>
                )}
                {queueStatus.queuedRuns.length > 0 && (
                  <span className="queue-bar-list">
                    排队中（{queueStatus.queuedRuns.length}）：
                    {queueStatus.queuedRuns.map((entry) => (
                      <button key={entry.runId} type="button" className="supervisor-task-link" onClick={() => setDetailId(entry.taskId)}>
                        #{entry.position} {entry.taskId}
                      </button>
                    ))}
                  </span>
                )}
              </div>
            )}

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
              <div className="board-scroll">
                <div className="kanban-board">
                  {STATUSES.map((status) => {
                    const tasks = filtered.filter((t) => t.status === status.id)
                    const Icon = STATUS_ICONS[status.id]
                    const canQuickAdd = status.id === 'saved' || status.id === 'todo'
                    return (
                      <section
                        key={status.id}
                        className={`kanban-column ${dragId && dropStatus === status.id ? 'drop-active' : ''}`}
                        style={{ '--column-color': status.color } as CSSProperties}
                        aria-label={`${status.label}队列`}
                        onDragOver={(e) => {
                          if (e.dataTransfer.types.includes(DRAG_TYPE)) {
                            e.preventDefault()
                            e.dataTransfer.dropEffect = 'move'
                            setDropStatus(status.id)
                          }
                        }}
                        onDragLeave={(e) => {
                          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropStatus(null)
                        }}
                        onDrop={(e) => {
                          e.preventDefault()
                          const id = e.dataTransfer.getData(DRAG_TYPE)
                          if (id) moveTask(id, status.id)
                          setDragId(null)
                          setDropStatus(null)
                        }}
                      >
                        <header className="column-header">
                          <span className="column-status-icon">
                            <Icon size={14} />
                          </span>
                          <h2>{status.label}</h2>
                          <span className="column-count">{status.id === 'in_progress' ? `${tasks.length}/${MAX_IN_PROGRESS_TASKS}` : tasks.length}</span>
                          {canQuickAdd && (
                            <button
                              className="icon-button column-plus"
                              aria-label={`在${status.label}中新建任务`}
                              title={`在「${status.label}」新建任务`}
                              onClick={() => setForm({ status: status.id })}
                            >
                              <Plus size={14} />
                            </button>
                          )}
                        </header>
                        <p className="column-hint">{status.hint}</p>
                        <div className="column-tasks">
                          {tasks.map((task) => (
                            <TaskCard
                              key={task.id}
                              task={task}
                              project={taskProject(task, data.projects)}
                              codexModels={codexModels}
                              queueInfo={queueStatus?.queuedRuns.find((entry) => entry.taskId === task.id)}
                              nowTick={nowTick}
                              isDragging={dragId === task.id}
                              onOpen={() => setDetailId(task.id)}
                              onDrag={(id) => {
                                setDragId(id)
                                if (!id) {
                                  setDropStatus(null)
                                  setDropTrash(false)
                                }
                              }}
                              onTrash={() => { void trashTask(task.id) }}
                            />
                          ))}
                          {tasks.length === 0 && (
                            <div className="column-empty">
                              <span>{hasFilters ? '无匹配任务' : '暂无任务'}</span>
                              {hasFilters ? (
                                <button type="button" onClick={resetFilters}>清除筛选</button>
                              ) : (
                                <small>{dragId ? '松手放入此列' : '拖动卡片到这里'}</small>
                              )}
                            </div>
                          )}
                        </div>
                        {canQuickAdd && (
                          <button className="column-add" onClick={() => setForm({ status: status.id })}>
                            <Plus size={14} />
                            <span>添加任务</span>
                          </button>
                        )}
                      </section>
                    )
                  })}
                </div>
              </div>
            ) : (
              <div className="task-table-wrap">
                <table className="task-table">
                  <thead>
                    <tr>
                      <th>任务</th>
                      <th>状态</th>
                      <th>所属项目</th>
                      <th>紧急程度</th>
                      <th>验收</th>
                      <th>模型</th>
                      <th>最近更新</th>
                      <th className="table-action-col" aria-label="快捷操作" />
                    </tr>
                  </thead>
                  <tbody>
                    {filtered.map((task) => {
                      const s = STATUSES.find((s) => s.id === task.status)!
                      const Icon = STATUS_ICONS[task.status]
                      const checkedCount = task.checklist.filter((item) => item.checked).length
                      return (
                        <tr key={task.id} className="table-row-interactive" onClick={() => setDetailId(task.id)}>
                          <td>
                            <button
                              type="button"
                              className="table-task"
                              onClick={(e) => {
                                e.stopPropagation()
                                setDetailId(task.id)
                              }}
                            >
                              <span className="task-id">{task.id}</span>
                              <strong>{task.title}</strong>
                            </button>
                          </td>
                          <td>
                            <span className="status-pill" style={{ color: s.color }}>
                              <Icon size={12} />
                              {s.label}
                            </span>
                          </td>
                          <td>
                            <ProjectDot project={taskProject(task, data.projects)} />
                          </td>
                          <td>
                            <UrgencyMark value={task.urgency} />
                          </td>
                          <td>
                            {task.checklist.length > 0 ? (
                              <span className={`card-chip ${checkedCount === task.checklist.length ? 'is-done' : ''}`}>
                                <ListChecks size={11} />
                                {checkedCount}/{task.checklist.length}
                              </span>
                            ) : (
                              <span className="muted">—</span>
                            )}
                          </td>
                          <td className="muted">{modelLabel(task.modelId, codexModels)}</td>
                          <td className="muted">{relativeTime(task.updatedAt)}</td>
                          <td className="table-action-cell">
                            <button
                              type="button"
                              className="icon-button table-trash-btn"
                              aria-label={`将 ${task.id} 移入垃圾箱`}
                              title="移入垃圾箱（可随时还原）"
                              onClick={(e) => {
                                e.stopPropagation()
                                void trashTask(task.id)
                              }}
                            >
                              <Trash2 size={14} />
                            </button>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
                {!filtered.length && (
                  <div className="table-empty">
                    <Search size={24} />
                    <strong>{hasFilters ? '没有找到匹配的任务' : '当前还没有任务'}</strong>
                    {hasFilters ? (
                      <button className="button secondary compact-btn" onClick={resetFilters}>
                        清除筛选
                      </button>
                    ) : (
                      <button className="button primary compact-btn" onClick={() => setForm({ status: 'todo' })}>
                        <Plus size={14} />新建第一条任务
                      </button>
                    )}
                  </div>
                )}
              </div>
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

      {form && (
        <TaskForm
          key={form.task?.id ?? `new-${form.status}`}
          projects={data.projects}
          codexModels={codexModels}
          modelsLoading={modelsLoading}
          modelsError={modelsError}
          onRefreshModels={(targetProjectId, refresh) => void loadCodexModels({ projectId: targetProjectId, refresh })}
          task={form.task}
          initialProject={activeProject?.id}
          initialStatus={form.status}
          onClose={() => setForm(null)}
          onSave={saveTask}
          onAttachmentBusy={setSaving}
          feedback={toast?.error ? toast.text : undefined}
        />
      )}
      {detail && !form && (
        <TaskDetail
          key={detail.id}
          task={detail}
          codexModels={codexModels}
          onModelsLoaded={(models) => { setCodexModels(models); setModelsError('') }}
          unavailable={!liveDetail}
          project={taskProject(detail, data.projects)}
          onClose={() => { setDetailId(null); setDecision(null) }}
          onEdit={() => {
            setForm({ task: detail, status: detail.status })
            setDetailId(null)
            setDecision(null)
          }}
          onMove={(s) => moveTask(detail.id, s)}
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
          onClose={() => setProjectForm(null)}
          feedback={toast?.error ? toast.text : undefined}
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
        open={supervisorOpen}
        state={supervisorState}
        tasks={data.tasks}
        projects={data.projects}
        codexModels={codexModels}
        focusTaskId={supervisorFocusTaskId}
        onClose={() => setSupervisorOpen(false)}
        onStateChange={setSupervisorState}
        onRefresh={refreshSupervisor}
        onBoardUpdated={(nextBoard) => setData(nextBoard)}
        onOpenTask={(taskId) => {
          setSupervisorOpen(false)
          setDetailId(taskId)
        }}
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
      {toast && (!toast.error || (!form && !detail && !projectForm)) && (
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
