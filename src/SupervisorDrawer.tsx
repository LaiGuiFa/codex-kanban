import { useEffect, useRef, useState, type FormEvent } from 'react'
import {
  AlertCircle,
  Bot,
  Check,
  ChevronDown,
  Loader2,
  MessageSquarePlus,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  Settings2,
  Sparkles,
  X,
} from 'lucide-react'
import { serviceRequest } from './api'
import { STATUSES, URGENCIES, type BoardData, type Project, type Task } from './data'
import type { CodexModel } from './codex-types'
import { MAX_SUPERVISOR_PROMPT_SHORTCUTS, MAX_SUPERVISOR_PROMPT_TITLE, MAX_SUPERVISOR_PROMPT_LENGTH } from './supervisor-types'
import type { SupervisorProposal, SupervisorState } from './supervisor-types'

const TRIGGER_LABELS = {
  chat: '对话',
  run_completed: '执行研判',
  review_completed: '审查闭环',
} as const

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
    <form onSubmit={(event) => void submit(event)}>
      <div className="modal-body">
        <p className="modal-intro">保存后显示为快捷按钮；点击只填入输入框，由你确认发送。</p>
        <label className="field">
          <span>标题 <em>*</em><small>最多 {MAX_SUPERVISOR_PROMPT_TITLE} 个字</small></span>
          <input required maxLength={MAX_SUPERVISOR_PROMPT_TITLE} value={title} onChange={(event) => setTitle(event.target.value)} placeholder="例如：每周进展汇报" />
        </label>
        <label className="field">
          <span>提示词 <em>*</em></span>
          <textarea required rows={8} maxLength={MAX_SUPERVISOR_PROMPT_LENGTH} value={prompt} onChange={(event) => setPrompt(event.target.value)} placeholder="填写要粘贴到主管输入框的提示词" />
        </label>
        {error && <p className="form-error" role="alert">{error}</p>}
      </div>
      <footer className="modal-footer">
        <button className="button secondary" type="button" onClick={onClose}>取消</button>
        <button className="button primary" type="submit" disabled={saving || !title.trim() || !prompt.trim()}>
          <Check size={16} />{saving ? '保存中…' : '保存提示词'}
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
  focusTaskId,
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
  focusTaskId?: string
  onClose: () => void
  onStateChange: (next: SupervisorState) => void
  onRefresh: () => Promise<void>
  onBoardUpdated: (board: BoardData) => void
  onOpenTask: (taskId: string) => void
  onNotify: (text: string, error?: boolean) => void
  onAddPrompt: () => void
}) {
  const [showSettings, setShowSettings] = useState(false)
  const [selectedProjectId, setSelectedProjectId] = useState('')
  const [selectedTaskId, setSelectedTaskId] = useState(focusTaskId ?? '')
  const [input, setInput] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [resetting, setResetting] = useState(false)
  const [busyProposalId, setBusyProposalId] = useState<string | null>(null)
  const [removingPromptId, setRemovingPromptId] = useState<string | null>(null)
  const [error, setError] = useState('')
  const listRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const focusedTaskProjectId = tasks.find((task) => task.id === focusTaskId)?.projectId

  useEffect(() => {
    if (open && focusTaskId) {
      setSelectedProjectId(focusedTaskProjectId ?? '')
      setSelectedTaskId(focusTaskId)
    }
  }, [open, focusTaskId, focusedTaskProjectId])

  useEffect(() => {
    if (selectedProjectId && !projects.some((project) => project.id === selectedProjectId)) {
      setSelectedProjectId('')
      setSelectedTaskId('')
      return
    }
    if (selectedTaskId && !tasks.some((task) => task.id === selectedTaskId && task.status !== 'done' && (!selectedProjectId || task.projectId === selectedProjectId))) {
      setSelectedTaskId('')
    }
  }, [projects, tasks, selectedProjectId, selectedTaskId])

  useEffect(() => {
    if (open && state && state.unreadCount > 0) {
      void serviceRequest('/api/supervisor/read', 'POST', {})
        .then((next) => onStateChange(next as SupervisorState))
        .catch(() => {})
    }
  }, [open, state?.unreadCount])

  useEffect(() => {
    if (open && listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight
    }
  }, [open, state?.messages.length, state?.busy])

  if (!open) return null

  const activeTasks = tasks.filter((task) => task.status !== 'done' && (!selectedProjectId || task.projectId === selectedProjectId))
  const config = state?.config
  const promptShortcuts = config?.promptShortcuts ?? []
  const promptLimitReached = promptShortcuts.length >= MAX_SUPERVISOR_PROMPT_SHORTCUTS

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
    try {
      const targetTaskId = explicitTaskId !== undefined ? explicitTaskId : selectedTaskId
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
    try {
      const next = await serviceRequest('/api/supervisor/reset', 'POST', { clearMessages }) as SupervisorState
      onStateChange(next)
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

  return (
    <div className="supervisor-backdrop" role="presentation" onClick={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <aside className="supervisor-drawer" aria-label="全局主管助手">
        <header className="supervisor-header">
          <div className="supervisor-title-wrap">
            <span className="supervisor-avatar">
              <Bot size={18} />
            </span>
            <div>
              <h2>全局主管助手</h2>
              <span className={`supervisor-status ${state?.busy ? 'is-busy' : ''}`}>
                {state?.busy ? (
                  <><Loader2 size={12} className="spin-icon" />{state.activeReason ?? '主管思考中…'}</>
                ) : config?.enabled ? (
                  '事件驱动在线 · 统筹全部项目'
                ) : (
                  '自动研判已暂停 · 仅手动对话'
                )}
              </span>
            </div>
          </div>
          <div className="supervisor-header-actions">
            <button className="icon-button" aria-label="添加自定义提示词" title={promptLimitReached ? `最多 ${MAX_SUPERVISOR_PROMPT_SHORTCUTS} 个，请先删除一个再新增` : '添加自定义提示词'} disabled={!config || promptLimitReached} onClick={onAddPrompt}>
              <Plus size={17} />
            </button>
            <button
              className={`icon-button ${showSettings ? 'is-active' : ''}`}
              aria-label="主管设置"
              title="主管与审查 Agent 设置"
              onClick={() => setShowSettings((prev) => !prev)}
            >
              <Settings2 size={17} />
            </button>
            <button className="icon-button" aria-label="刷新主管状态" title="刷新" onClick={() => void onRefresh()}>
              <RefreshCw size={16} />
            </button>
            <button className="icon-button" aria-label="关闭主管助手" onClick={onClose}>
              <X size={18} />
            </button>
          </div>
        </header>

        {showSettings && config && (
          <section className="supervisor-settings" aria-label="主管配置">
            <label className="supervisor-toggle">
              <input
                type="checkbox"
                checked={config.enabled}
                onChange={(e) => void updateConfig({ enabled: e.target.checked })}
              />
              <div>
                <strong>执行完成后自动唤醒主管研判与移卡</strong>
                <span>自动区分代码交付（进待审查）、调研/测试报告（直进待验收）与阻塞卡点（留进行中提醒）</span>
              </div>
            </label>
            <label className="supervisor-toggle">
              <input
                type="checkbox"
                checked={config.autoReviewOnInReview}
                onChange={(e) => void updateConfig({ autoReviewOnInReview: e.target.checked })}
              />
              <div>
                <strong>进入「待审查」后自动拉起专职代码审查 Agent</strong>
                <span>审查 Agent 仅只读审查不移卡且不占 3 个执行名额；审查完成后由主管退回待办排队（转述清单提醒，不自动返工）或推入待验收</span>
              </div>
            </label>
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
                      <option value={config.model}>{config.model}</option>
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
                      <option value={config.reviewerModel}>{config.reviewerModel}</option>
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
            </div>
            <div className="supervisor-session-meta">
              <span>
                {state?.threadId ? `持久会话：${state.threadId.slice(0, 14)}…（${state.effectiveModel ?? config.model}）` : '尚未建立主管会话，发送消息或等待事件自动建立'}
              </span>
              <div className="supervisor-session-actions">
                <button type="button" className="text-button" disabled={state?.busy || resetting || !state?.threadId} onClick={() => void resetSession(false)}>
                  <RotateCcw size={12} />重置线程
                </button>
                <button type="button" className="text-button" disabled={state?.busy || resetting} onClick={() => void resetSession(true)}>
                  清空记录
                </button>
              </div>
            </div>
          </section>
        )}

        {promptShortcuts.length > 0 && (
          <div className="supervisor-shortcuts" aria-label="自定义提示词">
            {promptShortcuts.map((shortcut) => (
              <div className="supervisor-shortcut" key={shortcut.id}>
                <button type="button" disabled={submitting} title={shortcut.prompt} onClick={() => {
                  setInput(shortcut.prompt)
                  inputRef.current?.focus()
                }}>
                  <Sparkles size={12} /><span>{shortcut.title}</span>
                </button>
                <button type="button" className="supervisor-shortcut-remove" aria-label={`删除提示词：${shortcut.title}`} title="删除此提示词" disabled={removingPromptId !== null} onClick={() => void removePromptShortcut(shortcut.id)}>
                  {removingPromptId === shortcut.id ? <Loader2 size={12} className="spin-icon" /> : <X size={12} />}
                </button>
              </div>
            ))}
            <span className="supervisor-shortcuts-hint">已添加 {promptShortcuts.length}/{MAX_SUPERVISOR_PROMPT_SHORTCUTS} 个{promptLimitReached ? '，删除一个后可新增' : ''}</span>
          </div>
        )}

        {error && <div className="supervisor-error" role="alert">{error}</div>}

        <div className="supervisor-messages" ref={listRef}>
          {(!state || state.messages.length === 0) && (
            <div className="supervisor-empty">
              <Bot size={28} strokeWidth={1.5} />
              <strong>我是全局主管 Agent</strong>
              <p>我始终以只读模式统筹全部项目（不占 3 个进行中执行名额）：执行结束后自动研判流转；代码审查有问题时由我退回「待办」排队并转述返工清单提醒你（绝不自动返工，绝不越权标为已完成）。</p>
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
            return (
            <article
              key={msg.id}
              className={`supervisor-msg role-${msg.role} ${msg.needsAttention ? 'needs-attention' : ''} ${msg.error ? 'has-error' : ''}`}
            >
              <div className="supervisor-msg-meta">
                <span className="supervisor-msg-role">
                  {msg.role === 'user' ? '我' : msg.role === 'supervisor' ? '主管 Agent' : '系统提示'}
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
                <time>{formatTime(msg.createdAt)}</time>
              </div>

              <div className="supervisor-msg-text">{msg.text}</div>

              {msg.actions && msg.actions.length > 0 && (
                <ul className="supervisor-actions-list">
                  {msg.actions.map((action, idx) => (
                    <li key={`${msg.id}-act-${idx}`}>
                      <button type="button" onClick={() => onOpenTask(action.taskId)}>
                        <Check size={12} />
                        <span>{action.detail}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}

              {msg.proposals && msg.proposals.length > 0 && (
                <div className="supervisor-proposals">
                  {msg.proposals.map((proposal) => (
                    <div key={proposal.id} className={`proposal-card status-${proposal.status}`}>
                      <div className="proposal-header">
                        <strong>
                          {proposal.kind === 'optimize_task' ? `优化任务 ${proposal.taskId}` : `建议新建任务 · ${projectName(proposal.projectId)}`}
                        </strong>
                        {proposal.status !== 'pending' && (
                          <span className="proposal-status-tag">
                            {proposal.status === 'applied' ? '已采纳' : '已忽略'}
                          </span>
                        )}
                      </div>
                      <p className="proposal-summary">{proposal.summary}</p>
                      {proposal.title && <div className="proposal-field"><span>标题：</span>{proposal.title}</div>}
                      {proposal.description && <pre className="proposal-desc">{proposal.description}</pre>}
                      {proposal.checklist && proposal.checklist.length > 0 && (
                        <ul className="proposal-checklist">
                          {proposal.checklist.map((item, idx) => <li key={idx}>{item}</li>)}
                        </ul>
                      )}
                      {proposal.kind === 'create_task' && (
                        <div className="proposal-meta">
                          <span>队列：{STATUSES.find((s) => s.id === (proposal.targetStatus ?? 'todo'))?.label}</span>
                          <span>紧急：{URGENCIES[proposal.urgency ?? 'normal']}</span>
                        </div>
                      )}
                      <div className="proposal-actions">
                        {proposal.status === 'pending' ? (
                          <>
                            <button
                              type="button"
                              className="button primary"
                              disabled={busyProposalId === proposal.id}
                              onClick={() => void handleProposal(proposal, 'apply')}
                            >
                              {proposal.kind === 'optimize_task' ? <><Check size={13} />采纳应用</> : <><Plus size={13} />一键建卡</>}
                            </button>
                            <button
                              type="button"
                              className="button secondary"
                              disabled={busyProposalId === proposal.id}
                              onClick={() => void handleProposal(proposal, 'dismiss')}
                            >
                              忽略
                            </button>
                          </>
                        ) : proposal.appliedTaskId ? (
                          <button type="button" className="text-button" onClick={() => onOpenTask(proposal.appliedTaskId!)}>
                            查看新任务 {proposal.appliedTaskId} →
                          </button>
                        ) : proposal.taskId && proposal.status === 'applied' ? (
                          <button type="button" className="text-button" onClick={() => onOpenTask(proposal.taskId!)}>
                            打开 {proposal.taskId} →
                          </button>
                        ) : null}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </article>
            )
          })}

          {state?.busy && (
            <div className="supervisor-thinking">
              <Loader2 size={14} className="spin-icon" />
              <span>{state.activeReason ?? '主管正在分析看板上下文…'}</span>
            </div>
          )}
        </div>

        <form className="supervisor-composer" onSubmit={handleSubmit}>
          <div className="supervisor-composer-context">
            <label className="field">
              <span>聚焦项目</span>
              <div className="select-wrap">
                <select value={selectedProjectId} onChange={(e) => {
                  setSelectedProjectId(e.target.value)
                  setSelectedTaskId('')
                }}>
                  <option value="">全局（全部项目）</option>
                  {projects.map((project) => (
                    <option key={project.id} value={project.id}>{project.name}</option>
                  ))}
                </select>
                <ChevronDown size={13} />
              </div>
            </label>
            <label className="field">
              <span>聚焦任务</span>
              <div className="select-wrap">
                <select value={selectedTaskId} onChange={(e) => setSelectedTaskId(e.target.value)}>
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
          </div>
          <div className="supervisor-composer-row">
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
              <span>Enter 发送 · Shift + Enter 换行</span>
              <div className="supervisor-composer-buttons">
                <button
                  type="button"
                  className="button secondary supervisor-new-chat-btn"
                  disabled={resetting || submitting || state?.busy || !state?.threadId}
                  title={!state?.threadId ? '当前已是新对话，发送消息后将建立新会话' : '断开当前主管会话，下一条消息开启新对话'}
                  onClick={() => void resetSession(false)}
                >
                  {resetting ? <Loader2 size={14} className="spin-icon" /> : <MessageSquarePlus size={14} />}
                  <span>{state?.threadId ? '新开对话' : '已是新对话'}</span>
                </button>
                <button type="submit" className="button primary" disabled={submitting || resetting || !input.trim()}>
                  <Send size={14} />发送
                </button>
              </div>
            </div>
          </div>
        </form>
      </aside>
    </div>
  )
}
