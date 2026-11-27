import { useRef, useState } from 'react'
import {
  Check,
  ChevronDown,
  Inbox,
  ListChecks,
  Lock,
  Paperclip,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  X,
} from 'lucide-react'
import {
  isTaskProjectLocked,
  MAX_CHECKLIST_ITEMS,
  MAX_CHECKLIST_TEXT,
  MAX_TASK_ATTACHMENTS,
  modelLabel,
  STATUSES,
  taskProject,
  type Project,
  type Status,
  type Task,
  type TaskDraft,
} from '../data'
import type { CodexModel } from '../codex-types'
import { Attachments } from '../Attachments'
import { Modal, STATUS_ICONS, UrgencyMark } from './ui'

export function TaskForm({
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
