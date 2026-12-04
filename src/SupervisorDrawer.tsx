import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  AlertCircle,
  ArrowDown,
  ArrowUpRight,
  Bot,
  Check,
  ChevronDown,
  Copy,
  FilePlus2,
  FolderKanban,
  Loader2,
  MessageSquarePlus,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  Settings2,
  Sparkles,
  Target,
  Trash2,
  Wand2,
  X,
} from 'lucide-react'
import { serviceRequest } from './api'
import { STATUSES, URGENCIES, type BoardData, type Project, type Task } from './data'
import type { CodexModel } from './codex-types'
import { MAX_SUPERVISOR_PROMPT_SHORTCUTS, MAX_SUPERVISOR_PROMPT_TITLE, MAX_SUPERVISOR_PROMPT_LENGTH } from './supervisor-types'
import type { SupervisorProposal, SupervisorState } from './supervisor-types'
import { MarkdownView } from './components/MarkdownView'
import { isSupervisorTaskAvailable, loadUiPreferences, saveUiPreferences } from './ui-preferences'

const TRIGGER_LABELS = {
  chat: '对话',
  run_completed: '执行研判',
  review_completed: '审查闭环',
} as const

const STARTER_PROMPTS = [
  {
    label: '梳理今天优先事项',
    prompt: '请帮我梳理当前所有项目的未完成任务，建议今天优先处理哪些，以及是否有潜在卡点。',
  },
  {
    label: '汇总待审查与阻塞项',
    prompt: '请汇总目前在「待审查」「待验收」以及存在阻塞或返工风险的任务进展与建议。',
  },
  {
    label: '优化任务描述与清单',
    prompt: '请帮我检查当前聚焦任务的描述和验收清单，给出更清晰、可执行的优化建议。',
  },
] as const

function formatTime(time: number) {
  return new Date(time).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
}

export function SupervisorPromptForm({ onClose, onSaved, onBusyChange }: {
  onClose: () => void
  onSaved: (state: SupervisorState) => void
  onBusyChange: (busy: boolean) => void
}) {
  const [title, setTitle] = useState('')
  const [prompt, setPrompt] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => { onBusyChange(saving); return () => onBusyChange(false) }, [saving, onBusyChange])

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (saving || !title.trim() || !prompt.trim()) return
    setSaving(true)
    setError('')
    try {
      const next = await serviceRequest('/api/supervisor/config', 'PATCH', {
        addPromptShortcut: { title: title.trim(), prompt },
      }) as SupervisorState
      onSaved(next)
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存提示词失败。')
    } finally {
      setSaving(false)
    }
  }

  return (
    <form className="modal-form" onSubmit={(event) => void submit(event)}>
      <div className="modal-body">
        <p className="modal-intro">保存后显示在主管输入框上方的快捷栏；点击仅填入输入框，由你确认后发送。</p>
        <label className="field">
          <span>
            标题 <em>*</em>
            <small>{title.length}/{MAX_SUPERVISOR_PROMPT_TITLE} 字</small>
          </span>
          <input
            required
            autoFocus
            maxLength={MAX_SUPERVISOR_PROMPT_TITLE}
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder="例如：每周进展汇报"
          />
        </label>
        <label className="field">
          <span>
            提示词 <em>*</em>
            <small>{prompt.length.toLocaleString()}/{MAX_SUPERVISOR_PROMPT_LENGTH.toLocaleString()}</small>
          </span>
          <textarea
            required
            rows={7}
            maxLength={MAX_SUPERVISOR_PROMPT_LENGTH}
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
            placeholder="填写要填入主管输入框的常用提示词内容…"
          />
        </label>
        {error && <p className="form-error" role="alert">{error}</p>}
      </div>
      <footer className="modal-footer">
        <button className="button secondary" type="button" onClick={onClose}>取消</button>
        <button className="button primary" type="submit" disabled={saving || !title.trim() || !prompt.trim()}>
          {saving ? <Loader2 size={15} className="spin-icon" /> : <Check size={15} />}
          {saving ? '保存中…' : '保存提示词'}
        </button>
      </footer>
    </form>
  )
}

export function SupervisorDrawer({
  open,
  state,
  tasks,
  projects,
  codexModels,
  boardLoaded = true,
  modelsLoaded,
  focusTaskId,
  onConsumeFocusTask,
  onClose,
  onStateChange,
  onRefresh,
  onBoardUpdated,
  onOpenTask,
  onNotify,
  onAddPrompt,
}: {
  open: boolean
  state: SupervisorState | null
  tasks: Task[]
  projects: Project[]
  codexModels: CodexModel[]
  boardLoaded?: boolean
  modelsLoaded?: boolean
  focusTaskId?: string
  onConsumeFocusTask?: () => void
  onClose: () => void
  onStateChange: (next: SupervisorState) => void
  onRefresh: () => Promise<void>
  onBoardUpdated: (board: BoardData) => void
  onOpenTask: (taskId: string) => void
  onNotify: (text: string, error?: boolean) => void
  onAddPrompt: () => void
}) {
  const [initialPrefs] = useState(loadUiPreferences)
  const [showSettings, setShowSettings] = useState(initialPrefs.supervisorShowSettings)
  const [confirmClear, setConfirmClear] = useState(false)
  const [selectedProjectId, setSelectedProjectId] = useState(() => (focusTaskId ? '' : initialPrefs.supervisorProjectId))
  const [selectedTaskId, setSelectedTaskId] = useState(() => focusTaskId ?? initialPrefs.supervisorTaskId)
  const [input, setInput] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [resetting, setResetting] = useState(false)
  const [busyProposalId, setBusyProposalId] = useState<string | null>(null)
  const [removingPromptId, setRemovingPromptId] = useState<string | null>(null)
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null)
  const [showScrollBottom, setShowScrollBottom] = useState(false)
  const [error, setError] = useState('')

  const listRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const isNearBottomRef = useRef(true)
  const forceScrollRef = useRef(false)
  const lastAppliedFocusRef = useRef<string | undefined>(undefined)

  useEffect(() => {
    if (!focusTaskId) {
      lastAppliedFocusRef.current = undefined
      return
    }
    if (!open || !boardLoaded || lastAppliedFocusRef.current === focusTaskId) return
    lastAppliedFocusRef.current = focusTaskId
    const target = tasks.find((task) => task.id === focusTaskId && task.status !== 'done')
    if (target) {
      setSelectedProjectId(target.projectId)
      setSelectedTaskId(target.id)
    } else {
      setSelectedTaskId('')
    }
    onConsumeFocusTask?.()
  }, [open, focusTaskId, boardLoaded, tasks, onConsumeFocusTask])

  useEffect(() => {
    if (!open) {
      setConfirmClear(false)
    } else {
      forceScrollRef.current = true
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (document.querySelector('dialog[open]')) return
      event.preventDefault()
      onClose()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [open, onClose])

  useEffect(() => {
    if (!boardLoaded) return
    if (selectedProjectId && !projects.some((project) => project.id === selectedProjectId)) {
      setSelectedProjectId('')
      setSelectedTaskId('')
      return
    }
    if (selectedTaskId && !isSupervisorTaskAvailable(selectedTaskId, selectedProjectId, tasks)) {
      setSelectedTaskId('')
    }
  }, [boardLoaded, projects, tasks, selectedProjectId, selectedTaskId])

  useEffect(() => {
    saveUiPreferences({
      supervisorShowSettings: showSettings,
      supervisorProjectId: selectedProjectId,
      supervisorTaskId: selectedTaskId,
    })
  }, [showSettings, selectedProjectId, selectedTaskId])

  useEffect(() => {
    if (open && state && state.unreadCount > 0) {
      void serviceRequest('/api/supervisor/read', 'POST', {})
        .then((next) => onStateChange(next as SupervisorState))
        .catch(() => {})
    }
  }, [open, state?.unreadCount])

  useEffect(() => {
    const el = listRef.current
    if (!open || !el) return
    if (forceScrollRef.current || isNearBottomRef.current) {
      el.scrollTop = el.scrollHeight
      forceScrollRef.current = false
      setShowScrollBottom(false)
      return
    }
    const frame = requestAnimationFrame(() => {
      const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
      const nearBottom = distanceFromBottom < 80
      isNearBottomRef.current = nearBottom
      setShowScrollBottom(!nearBottom)
    })
    return () => cancelAnimationFrame(frame)
  }, [open, state?.messages.length, state?.busy, showSettings])

  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.style.height = 'auto'
    const nextHeight = Math.min(Math.max(el.scrollHeight, 48), 168)
    el.style.height = `${nextHeight}px`
  }, [input, open])

  const handleScroll = useCallback(() => {
    const el = listRef.current
    if (!el) return
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    const nearBottom = distanceFromBottom < 80
    isNearBottomRef.current = nearBottom
    setShowScrollBottom(!nearBottom)
  }, [])

  const scrollToBottom = useCallback((smooth = true) => {
    const el = listRef.current
    if (!el) return
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' })
    isNearBottomRef.current = true
    setShowScrollBottom(false)
  }, [])

  const pendingProposalCount = useMemo(() => {
    if (!state?.messages) return 0
    return state.messages.reduce(
      (sum, msg) => sum + (msg.proposals?.filter((p) => p.status === 'pending').length ?? 0),
      0,
    )
  }, [state?.messages])

  if (!open) return null

  const effectiveModelsLoaded = modelsLoaded ?? codexModels.length > 0
  const effectiveProjectId = boardLoaded && selectedProjectId && projects.some((project) => project.id === selectedProjectId)
    ? selectedProjectId
    : ''
  const activeTasks = tasks.filter((task) => task.status !== 'done' && (!effectiveProjectId || task.projectId === effectiveProjectId))
  const effectiveTaskId = boardLoaded && selectedTaskId && activeTasks.some((task) => task.id === selectedTaskId)
    ? selectedTaskId
    : ''
  const config = state?.config
  const promptShortcuts = config?.promptShortcuts ?? []
  const promptLimitReached = promptShortcuts.length >= MAX_SUPERVISOR_PROMPT_SHORTCUTS

  const fillInput = (text: string) => {
    setInput(text)
    requestAnimationFrame(() => {
      const el = inputRef.current
      if (!el) return
      el.focus()
      el.setSelectionRange(text.length, text.length)
    })
  }

  const handleRefresh = async () => {
    if (refreshing) return
    setRefreshing(true)
    try {
      await onRefresh()
    } finally {
      setRefreshing(false)
    }
  }

  const handleCopyMessage = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedMsgId(id)
      window.setTimeout(() => {
        setCopiedMsgId((prev) => (prev === id ? null : prev))
      }, 1600)
    } catch {
      onNotify('复制失败，请手动选中复制', true)
    }
  }

  const removePromptShortcut = async (id: string) => {
    if (removingPromptId) return
    setRemovingPromptId(id)
    setError('')
    try {
      const next = await serviceRequest('/api/supervisor/config', 'PATCH', { removePromptShortcutId: id }) as SupervisorState
      onStateChange(next)
      onNotify('自定义提示词已删除')
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除提示词失败。')
    } finally {
      setRemovingPromptId(null)
    }
  }

  const sendMessage = async (text: string, explicitTaskId?: string) => {
    const trimmed = text.trim()
    if (!trimmed || submitting) return
    setSubmitting(true)
    setError('')
    forceScrollRef.current = true
    try {
      const rawTargetTaskId = explicitTaskId !== undefined ? explicitTaskId : effectiveTaskId
      const targetTaskId = rawTargetTaskId && activeTasks.some((task) => task.id === rawTargetTaskId) ? rawTargetTaskId : ''
      const next = await serviceRequest('/api/supervisor/chat', 'POST', {
        message: trimmed,
        ...(targetTaskId ? { taskId: targetTaskId } : {}),
      }) as SupervisorState
      onStateChange(next)
      setInput('')
    } catch (err) {
      setError(err instanceof Error ? err.message : '发送给主管失败。')
    } finally {
      setSubmitting(false)
    }
  }

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault()
    void sendMessage(input)
  }

  const updateConfig = async (patch: Record<string, unknown>) => {
    setError('')
    try {
      const next = await serviceRequest('/api/supervisor/config', 'PATCH', patch) as SupervisorState
      onStateChange(next)
      onNotify('主管配置已保存')
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存配置失败。')
    }
  }

  const resetSession = async (clearMessages: boolean) => {
    if (resetting || submitting || state?.busy) return
    setResetting(true)
    setError('')
    if (!clearMessages) forceScrollRef.current = true
    try {
      const next = await serviceRequest('/api/supervisor/reset', 'POST', { clearMessages }) as SupervisorState
      onStateChange(next)
      setConfirmClear(false)
      if (clearMessages) {
        setShowSettings(false)
        setShowScrollBottom(false)
        isNearBottomRef.current = true
      }
      onNotify(clearMessages ? '主管会话与记录已清空' : '已开启新对话，下一条消息将建立新的主管会话')
      if (!clearMessages) inputRef.current?.focus()
    } catch (err) {
      setError(err instanceof Error ? err.message : '重置会话失败。')
    } finally {
      setResetting(false)
    }
  }

  const handleProposal = async (proposal: SupervisorProposal, action: 'apply' | 'dismiss') => {
    setBusyProposalId(proposal.id)
    setError('')
    try {
      if (action === 'apply') {
        const result = await serviceRequest(`/api/supervisor/proposals/${proposal.id}/apply`, 'POST', {}) as {
          state: SupervisorState
          board: BoardData
        }
        onStateChange(result.state)
        onBoardUpdated(result.board)
        onNotify(proposal.kind === 'optimize_task' ? `已采纳并更新 ${proposal.taskId}` : '已采纳主管建议并创建新任务')
      } else {
        const next = await serviceRequest(`/api/supervisor/proposals/${proposal.id}/dismiss`, 'POST', {}) as SupervisorState
        onStateChange(next)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '处理提案失败。')
    } finally {
      setBusyProposalId(null)
    }
  }

  const projectName = (projectId?: string) => projects.find((entry) => entry.id === projectId)?.name ?? projectId ?? '未指定项目'
  const activeModelLabel = state?.effectiveModel || (config?.model && config.model !== 'default' ? config.model : '')
  const hasFocus = Boolean(effectiveProjectId || effectiveTaskId)

  return (
    <div className="supervisor-backdrop" role="presentation" onClick={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <aside className="supervisor-drawer" aria-label="全局主管助手">
        <header className="supervisor-header">
          <div className="supervisor-title-wrap">
            <span className={`supervisor-avatar ${state?.busy ? 'is-busy' : ''}`}>
              <Bot size={18} />
            </span>
            <div className="supervisor-title-body">
              <div className="supervisor-title-row">
                <h2>全局主管助手</h2>
                {activeModelLabel && (
                  <span className="supervisor-model-pill" title={`当前主管模型：${activeModelLabel}`}>
                    {activeModelLabel}
                  </span>
                )}
                {pendingProposalCount > 0 && (
                  <button
                    type="button"
                    className="supervisor-pending-pill"
                    title="定位到最新提案"
                    onClick={() => scrollToBottom(true)}
                  >
                    {pendingProposalCount} 条待确认提案
                  </button>
                )}
              </div>
              <span className={`supervisor-status ${state?.busy ? 'is-busy' : config?.enabled ? 'is-online' : 'is-paused'}`}>
                {state?.busy ? (
                  <>
                    <Loader2 size={12} className="spin-icon" />
                    <span>{state.activeReason ?? '主管思考中…'}</span>
                  </>
                ) : (
                  <>
                    <i className="supervisor-status-dot" aria-hidden="true" />
                    <span>{config?.enabled ? '事件驱动在线 · 只读统筹全部项目' : '自动研判已暂停 · 仅手动对话'}</span>
                  </>
                )}
              </span>
            </div>
          </div>

          <div className="supervisor-header-actions">
            <button
              type="button"
              className={`supervisor-header-pill ${showSettings ? 'is-active' : ''}`}
              aria-label="主管设置"
              aria-expanded={showSettings}
              title="主管与审查 Agent 设置"
              onClick={() => {
                setShowSettings((prev) => !prev)
                setConfirmClear(false)
              }}
            >
              <Settings2 size={14} />
              <span>设置</span>
            </button>
            <button
              type="button"
              className="icon-button"
              aria-label="刷新主管状态"
              title="刷新主管状态"
              disabled={refreshing}
              onClick={() => void handleRefresh()}
            >
              <RefreshCw size={15} className={refreshing ? 'spin-icon' : ''} />
            </button>
            <span className="supervisor-header-divider" aria-hidden="true" />
            <button type="button" className="icon-button close-button" aria-label="关闭主管助手" title="关闭 (Esc)" onClick={onClose}>
              <X size={17} />
            </button>
          </div>
        </header>

        {showSettings && config && (
          <section className="supervisor-settings" aria-label="主管配置">
            <div className="supervisor-settings-section">
              <div className="supervisor-settings-heading">自动化规则</div>
              <div className="supervisor-toggle-list">
                <label className="supervisor-toggle-card">
                  <div className="supervisor-toggle-copy">
                    <strong>执行完成后自动唤醒主管研判与移卡</strong>
                    <span>自动区分代码交付（进待审查）、调研/测试报告（直进待验收）与阻塞卡点（留进行中提醒）</span>
                  </div>
                  <span className="supervisor-switch">
                    <input
                      type="checkbox"
                      checked={config.enabled}
                      onChange={(e) => void updateConfig({ enabled: e.target.checked })}
                    />
                    <span className="supervisor-switch-track" aria-hidden="true" />
                  </span>
                </label>

                <label className="supervisor-toggle-card">
                  <div className="supervisor-toggle-copy">
                    <strong>进入「待审查」后自动拉起专职代码审查 Agent</strong>
                    <span>仅只读审查不移卡且不占 3 个执行名额；审查后由主管退回待办排队并转述返工清单，或推入待验收</span>
                  </div>
                  <span className="supervisor-switch">
                    <input
                      type="checkbox"
                      checked={config.autoReviewOnInReview}
                      onChange={(e) => void updateConfig({ autoReviewOnInReview: e.target.checked })}
                    />
                    <span className="supervisor-switch-track" aria-hidden="true" />
                  </span>
                </label>
              </div>
            </div>

            <div className="supervisor-settings-section">
              <div className="supervisor-settings-heading">模型与提醒阈值</div>
              <div className="supervisor-settings-grid">
                <label className="field">
                  <span>主管模型</span>
                  <div className="select-wrap">
                    <select value={config.model} onChange={(e) => void updateConfig({ model: e.target.value })}>
                      <option value="default">跟随 Codex 默认模型</option>
                      {codexModels.map((entry) => (
                        <option key={entry.id} value={entry.id}>{entry.name}{entry.isDefault ? '（默认）' : ''}</option>
                      ))}
                      {config.model !== 'default' && !codexModels.some((entry) => entry.id === config.model) && (
                        <option value={config.model}>
                          {config.model}{effectiveModelsLoaded ? '（当前不可用）' : ''}
                        </option>
                      )}
                    </select>
                    <ChevronDown size={14} />
                  </div>
                </label>
                <label className="field">
                  <span>代码审查 Agent 模型</span>
                  <div className="select-wrap">
                    <select value={config.reviewerModel} onChange={(e) => void updateConfig({ reviewerModel: e.target.value })}>
                      <option value="default">跟随 Codex 默认模型</option>
                      {codexModels.map((entry) => (
                        <option key={entry.id} value={entry.id}>{entry.name}{entry.isDefault ? '（默认）' : ''}</option>
                      ))}
                      {config.reviewerModel !== 'default' && !codexModels.some((entry) => entry.id === config.reviewerModel) && (
                        <option value={config.reviewerModel}>
                          {config.reviewerModel}{effectiveModelsLoaded ? '（当前不可用）' : ''}
                        </option>
                      )}
                    </select>
                    <ChevronDown size={14} />
                  </div>
                </label>
                <label className="field">
                  <span>返工提醒阈值</span>
                  <div className="select-wrap">
                    <select
                      value={config.maxReworkCycles}
                      onChange={(e) => void updateConfig({ maxReworkCycles: Number(e.target.value) })}
                    >
                      {[1, 2, 3, 4, 5].map((num) => (
                        <option key={num} value={num}>退回 {num} 次后升级提醒</option>
                      ))}
                    </select>
                    <ChevronDown size={14} />
                  </div>
                </label>
                <label className="field">
                  <span>新任务启动间隔</span>
                  <div className="select-wrap">
                    <select
                      aria-label="新任务启动间隔"
                      value={config.executionStartIntervalSeconds ?? 180}
                      onChange={(e) => void updateConfig({ executionStartIntervalSeconds: Number(e.target.value) })}
                    >
                      {[
                        { sec: 0, label: '不等待（0 秒）' },
                        { sec: 30, label: '30 秒' },
                        { sec: 60, label: '1 分钟' },
                        { sec: 180, label: '3 分钟（默认）' },
                        { sec: 300, label: '5 分钟' },
                      ].map((opt) => (
                        <option key={opt.sec} value={opt.sec}>{opt.label}</option>
                      ))}
                    </select>
                    <ChevronDown size={14} />
                  </div>
                </label>
                <label className="field">
                  <span>满载名额冷却</span>
                  <div className="select-wrap">
                    <select
                      aria-label="满载名额冷却"
                      value={config.executionCooldownSeconds ?? 300}
                      onChange={(e) => void updateConfig({ executionCooldownSeconds: Number(e.target.value) })}
                    >
                      {[
                        { sec: 0, label: '不冷却（0 秒）' },
                        { sec: 60, label: '1 分钟' },
                        { sec: 180, label: '3 分钟' },
                        { sec: 300, label: '5 分钟（默认）' },
                        { sec: 600, label: '10 分钟' },
                      ].map((opt) => (
                        <option key={opt.sec} value={opt.sec}>{opt.label}</option>
                      ))}
                    </select>
                    <ChevronDown size={14} />
                  </div>
                </label>
                <label className="field">
                  <span>代码审查间隔</span>
                  <div className="select-wrap">
                    <select
                      aria-label="代码审查间隔"
                      value={config.reviewCooldownSeconds ?? 180}
                      onChange={(e) => void updateConfig({ reviewCooldownSeconds: Number(e.target.value) })}
                    >
                      {[
                        { sec: 0, label: '不等待（0 秒）' },
                        { sec: 30, label: '30 秒' },
                        { sec: 60, label: '1 分钟' },
                        { sec: 180, label: '3 分钟（默认）' },
                        { sec: 300, label: '5 分钟' },
                      ].map((opt) => (
                        <option key={opt.sec} value={opt.sec}>{opt.label}</option>
                      ))}
                    </select>
                    <ChevronDown size={14} />
                  </div>
                </label>
              </div>
            </div>

            <div className="supervisor-session-meta">
              <div className="supervisor-session-info">
                <span className={`supervisor-session-dot ${state?.threadId ? 'is-linked' : ''}`} aria-hidden="true" />
                <span>
                  {state?.threadId
                    ? `持久会话 ${state.threadId.slice(0, 12)}…（${state.effectiveModel ?? config.model}）`
                    : '尚未建立主管会话，发送消息或等待事件自动建立'}
                </span>
              </div>
              {confirmClear ? (
                <div className="supervisor-clear-confirm">
                  <span>清空全部记录？</span>
                  <button
                    type="button"
                    className="button danger supervisor-mini-btn"
                    disabled={state?.busy || resetting}
                    onClick={() => void resetSession(true)}
                  >
                    确认清空
                  </button>
                  <button
                    type="button"
                    className="button secondary supervisor-mini-btn"
                    onClick={() => setConfirmClear(false)}
                  >
                    取消
                  </button>
                </div>
              ) : (
                <div className="supervisor-session-actions">
                  <button
                    type="button"
                    className="supervisor-meta-btn"
                    disabled={state?.busy || resetting || !state?.threadId}
                    onClick={() => void resetSession(false)}
                  >
                    <RotateCcw size={12} />重置线程
                  </button>
                  <button
                    type="button"
                    className="supervisor-meta-btn is-danger"
                    disabled={state?.busy || resetting}
                    onClick={() => setConfirmClear(true)}
                  >
                    <Trash2 size={12} />清空记录
                  </button>
                </div>
              )}
            </div>
          </section>
        )}

        {error && (
          <div className="supervisor-error" role="alert">
            <AlertCircle size={15} />
            <span>{error}</span>
            <button type="button" className="icon-button" aria-label="关闭错误提示" onClick={() => setError('')}>
              <X size={13} />
            </button>
          </div>
        )}

        <div className="supervisor-messages-shell">
          <div className="supervisor-messages" ref={listRef} onScroll={handleScroll}>
            {(!state || state.messages.length === 0) && (
              <div className="supervisor-empty">
                <div className="supervisor-empty-hero">
                  <span className="supervisor-empty-icon">
                    <Bot size={26} strokeWidth={1.7} />
                  </span>
                  <strong>全局主管 Agent 已就绪</strong>
                  <p>
                    帮你跨项目研判执行结果、转述代码审查返工清单、梳理今日优先级，并提供可一键采纳的需求优化与拆卡提案。
                  </p>
                  <div className="supervisor-capability-chips">
                    <span>只读统筹全部项目</span>
                    <span>不占 3 个执行名额</span>
                    <span>不自动返工 · 提案需人工采纳</span>
                  </div>
                </div>
                <div className="supervisor-starters">
                  <span className="supervisor-starters-label">试试这样问</span>
                  <div className="supervisor-starters-grid">
                    {STARTER_PROMPTS.map((item) => (
                      <button
                        key={item.label}
                        type="button"
                        className="supervisor-starter-chip"
                        onClick={() => fillInput(item.prompt)}
                      >
                        <Sparkles size={13} />
                        <span>{item.label}</span>
                        <ArrowUpRight size={13} className="supervisor-starter-arrow" />
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {state?.messages.map((msg) => {
              if (msg.role === 'system' && !msg.error && !msg.trigger && !msg.needsAttention) {
                return (
                  <div key={msg.id} className="supervisor-session-divider" role="status">
                    <span>{msg.text}</span>
                    <time>{formatTime(msg.createdAt)}</time>
                  </div>
                )
              }

              const isUser = msg.role === 'user'

              return (
                <article
                  key={msg.id}
                  className={`supervisor-msg role-${msg.role} ${msg.needsAttention ? 'needs-attention' : ''} ${msg.error ? 'has-error' : ''}`}
                >
                  <div className="supervisor-msg-meta">
                    <div className="supervisor-msg-meta-left">
                      {!isUser && (
                        <span className="supervisor-msg-avatar" aria-hidden="true">
                          <Bot size={12} />
                        </span>
                      )}
                      <span className="supervisor-msg-role">
                        {isUser ? '我' : msg.role === 'supervisor' ? '主管 Agent' : '系统提示'}
                      </span>
                      {msg.trigger && <span className="supervisor-badge">{TRIGGER_LABELS[msg.trigger]}</span>}
                      {msg.taskId && (
                        <button type="button" className="supervisor-task-link" onClick={() => onOpenTask(msg.taskId!)}>
                          {msg.taskId}
                        </button>
                      )}
                      {msg.needsAttention && (
                        <span className="supervisor-attention-badge"><AlertCircle size={11} />需关注</span>
                      )}
                    </div>
                    <div className="supervisor-msg-meta-right">
                      {!isUser && msg.text && (
                        <button
                          type="button"
                          className={`supervisor-copy-btn ${copiedMsgId === msg.id ? 'is-copied' : ''}`}
                          title={copiedMsgId === msg.id ? '已复制' : '复制回复内容'}
                          aria-label="复制消息内容"
                          onClick={() => void handleCopyMessage(msg.id, msg.text)}
                        >
                          {copiedMsgId === msg.id ? <Check size={12} /> : <Copy size={12} />}
                        </button>
                      )}
                      <time>{formatTime(msg.createdAt)}</time>
                    </div>
                  </div>

                  <div className={`supervisor-msg-text ${isUser ? 'is-plain' : 'is-rich'}`}>
                    {isUser ? msg.text : <MarkdownView content={msg.text} />}
                  </div>

                  {msg.actions && msg.actions.length > 0 && (
                    <div className="supervisor-actions-wrap">
                      <span className="supervisor-subblock-label">已执行流转</span>
                      <ul className="supervisor-actions-list">
                        {msg.actions.map((action, idx) => (
                          <li key={`${msg.id}-act-${idx}`}>
                            <button type="button" onClick={() => onOpenTask(action.taskId)}>
                              <span className="supervisor-action-check" aria-hidden="true">
                                <Check size={11} />
                              </span>
                              <span className="supervisor-action-detail">{action.detail}</span>
                              <ArrowUpRight size={13} className="supervisor-action-arrow" />
                            </button>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {msg.proposals && msg.proposals.length > 0 && (
                    <div className="supervisor-proposals">
                      {msg.proposals.map((proposal) => {
                        const isBusy = busyProposalId === proposal.id
                        const isOptimize = proposal.kind === 'optimize_task'
                        return (
                          <div key={proposal.id} className={`proposal-card status-${proposal.status}`}>
                            <div className="proposal-header">
                              <div className="proposal-title-wrap">
                                <span className={`proposal-kind-icon ${isOptimize ? 'is-optimize' : 'is-create'}`}>
                                  {isOptimize ? <Wand2 size={13} /> : <FilePlus2 size={13} />}
                                </span>
                                <strong>
                                  {isOptimize ? `优化任务 ${proposal.taskId}` : `建议新建任务 · ${projectName(proposal.projectId)}`}
                                </strong>
                              </div>
                              <span className={`proposal-status-tag status-${proposal.status}`}>
                                {proposal.status === 'pending' ? '待确认' : proposal.status === 'applied' ? '已采纳' : '已忽略'}
                              </span>
                            </div>

                            {proposal.summary && <p className="proposal-summary">{proposal.summary}</p>}

                            {proposal.title && (
                              <div className="proposal-field">
                                <span>建议标题</span>
                                <strong>{proposal.title}</strong>
                              </div>
                            )}

                            {proposal.description && (
                              <div className="proposal-desc-wrap">
                                <span className="proposal-desc-label">内容预览</span>
                                <pre className="proposal-desc">{proposal.description}</pre>
                              </div>
                            )}

                            {proposal.checklist && proposal.checklist.length > 0 && (
                              <div className="proposal-checklist-wrap">
                                <span className="proposal-desc-label">验收清单（{proposal.checklist.length} 项）</span>
                                <ul className="proposal-checklist">
                                  {proposal.checklist.map((item, idx) => <li key={idx}>{item}</li>)}
                                </ul>
                              </div>
                            )}

                            {proposal.coordination && <div className="proposal-desc-wrap">
                              <span className="proposal-desc-label">交接信息（采纳后保存，不会启动执行）</span>
                              <pre className="proposal-desc">{JSON.stringify(proposal.coordination, null, 2)}</pre>
                            </div>}

                            {proposal.kind === 'create_task' && (
                              <div className="proposal-meta">
                                <span className="proposal-meta-pill">
                                  队列：{STATUSES.find((s) => s.id === (proposal.targetStatus ?? 'todo'))?.label}
                                </span>
                                <span className={`proposal-meta-pill urgency-${proposal.urgency ?? 'normal'}`}>
                                  紧急度：{URGENCIES[proposal.urgency ?? 'normal']}
                                </span>
                              </div>
                            )}

                            <div className="proposal-actions">
                              {proposal.status === 'pending' ? (
                                <>
                                  <button
                                    type="button"
                                    className="button primary"
                                    disabled={isBusy}
                                    onClick={() => void handleProposal(proposal, 'apply')}
                                  >
                                    {isBusy ? (
                                      <Loader2 size={13} className="spin-icon" />
                                    ) : isOptimize ? (
                                      <Check size={13} />
                                    ) : (
                                      <Plus size={13} />
                                    )}
                                    {isOptimize ? '采纳应用' : '一键建卡'}
                                  </button>
                                  <button
                                    type="button"
                                    className="button secondary"
                                    disabled={isBusy}
                                    onClick={() => void handleProposal(proposal, 'dismiss')}
                                  >
                                    忽略
                                  </button>
                                </>
                              ) : proposal.appliedTaskId ? (
                                <button type="button" className="proposal-jump-link" onClick={() => onOpenTask(proposal.appliedTaskId!)}>
                                  <span>查看新任务 {proposal.appliedTaskId}</span>
                                  <ArrowUpRight size={13} />
                                </button>
                              ) : proposal.taskId && proposal.status === 'applied' ? (
                                <button type="button" className="proposal-jump-link" onClick={() => onOpenTask(proposal.taskId!)}>
                                  <span>打开任务 {proposal.taskId}</span>
                                  <ArrowUpRight size={13} />
                                </button>
                              ) : null}
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </article>
              )
            })}

            {state?.busy && (
              <div className="supervisor-thinking" role="status" aria-live="polite">
                <span className="supervisor-msg-avatar is-thinking" aria-hidden="true">
                  <Bot size={12} />
                </span>
                <Loader2 size={14} className="spin-icon" />
                <span>{state.activeReason ?? '主管正在分析看板上下文…'}</span>
              </div>
            )}
          </div>

          {showScrollBottom && (state?.messages.length ?? 0) > 0 && (
            <button
              type="button"
              className="supervisor-scroll-bottom"
              onClick={() => scrollToBottom(true)}
            >
              <ArrowDown size={13} />
              <span>回到底部</span>
            </button>
          )}
        </div>

        <form className="supervisor-composer" onSubmit={handleSubmit}>
          <div className="supervisor-shortcuts-bar" aria-label="自定义提示词">
            <div className="supervisor-shortcuts-track">
              {promptShortcuts.map((shortcut) => (
                <div className="supervisor-shortcut" key={shortcut.id}>
                  <button
                    type="button"
                    className="supervisor-shortcut-fill"
                    disabled={submitting}
                    title={shortcut.prompt}
                    onClick={() => fillInput(shortcut.prompt)}
                  >
                    <Sparkles size={11} />
                    <span>{shortcut.title}</span>
                  </button>
                  <button
                    type="button"
                    className="supervisor-shortcut-remove"
                    aria-label={`删除提示词：${shortcut.title}`}
                    title="删除此提示词"
                    disabled={removingPromptId !== null}
                    onClick={() => void removePromptShortcut(shortcut.id)}
                  >
                    {removingPromptId === shortcut.id ? <Loader2 size={11} className="spin-icon" /> : <X size={11} />}
                  </button>
                </div>
              ))}
              <button
                type="button"
                className="supervisor-shortcut-add"
                aria-label="添加自定义提示词"
                title={promptLimitReached ? `最多 ${MAX_SUPERVISOR_PROMPT_SHORTCUTS} 个，请先删除一个再新增` : '添加自定义快捷提示词'}
                disabled={!config || promptLimitReached}
                onClick={onAddPrompt}
              >
                <Plus size={12} />
                <span>{promptShortcuts.length === 0 ? '添加快捷提示词' : '提示词'}</span>
                <small>{promptShortcuts.length}/{MAX_SUPERVISOR_PROMPT_SHORTCUTS}</small>
              </button>
            </div>
          </div>

          <div className="supervisor-composer-context">
            <label className="supervisor-context-select">
              <FolderKanban size={13} className="supervisor-context-icon" />
              <div className="select-wrap">
                <select
                  aria-label="聚焦项目"
                  value={effectiveProjectId}
                  onChange={(e) => {
                    setSelectedProjectId(e.target.value)
                    setSelectedTaskId('')
                  }}
                >
                  <option value="">全局（全部项目）</option>
                  {projects.map((project) => (
                    <option key={project.id} value={project.id}>{project.name}</option>
                  ))}
                </select>
                <ChevronDown size={13} />
              </div>
            </label>
            <label className="supervisor-context-select is-task">
              <Target size={13} className="supervisor-context-icon" />
              <div className="select-wrap">
                <select
                  aria-label="聚焦任务"
                  value={effectiveTaskId}
                  onChange={(e) => setSelectedTaskId(e.target.value)}
                >
                  <option value="">不聚焦具体任务</option>
                  {activeTasks.map((task) => (
                    <option key={task.id} value={task.id}>
                      {task.id} · {task.title}
                    </option>
                  ))}
                </select>
                <ChevronDown size={13} />
              </div>
            </label>
            {hasFocus && (
              <button
                type="button"
                className="supervisor-context-clear"
                title="清除项目与任务聚焦"
                aria-label="清除聚焦"
                onClick={() => {
                  setSelectedProjectId('')
                  setSelectedTaskId('')
                }}
              >
                <X size={13} />
              </button>
            )}
          </div>

          <div className="supervisor-input-box">
            <textarea
              ref={inputRef}
              rows={2}
              maxLength={10_000}
              aria-label="给主管的消息"
              placeholder="告诉主管你的需求：例如「优化 KB-003 提示词」「把 KB-002 移回待办」「帮我梳理今天先做什么」…"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  void sendMessage(input)
                }
              }}
            />
            <div className="supervisor-composer-actions">
              <span className="supervisor-composer-hint">Enter 发送 · Shift + Enter 换行</span>
              <div className="supervisor-composer-buttons">
                <button
                  type="button"
                  className="button secondary supervisor-new-chat-btn"
                  disabled={resetting || submitting || state?.busy || !state?.threadId}
                  title={!state?.threadId ? '当前已是新对话，发送消息后将建立新会话' : '断开当前主管会话，下一条消息开启新对话'}
                  onClick={() => void resetSession(false)}
                >
                  {resetting ? <Loader2 size={13} className="spin-icon" /> : <MessageSquarePlus size={13} />}
                  <span>{state?.threadId ? '新开对话' : '已是新对话'}</span>
                </button>
                <button
                  type="submit"
                  className="button primary supervisor-send-btn"
                  disabled={submitting || resetting || !input.trim()}
                >
                  {submitting ? <Loader2 size={13} className="spin-icon" /> : <Send size={13} />}
                  <span>{submitting ? '发送中' : '发送'}</span>
                </button>
              </div>
            </div>
          </div>
        </form>
      </aside>
    </div>
  )
}
