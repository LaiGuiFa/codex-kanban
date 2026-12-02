import { useEffect, useRef, useState } from 'react'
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
  isLegacyPlaceholderModel,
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
import type { GitBranches } from '../git-types'
import { serviceRequest } from '../api'
import { Attachments } from '../Attachments'
import { loadUiPreferences, resolveAvailableModel, saveUiPreferences } from '../ui-preferences'
import { Modal, STATUS_ICONS, UrgencyMark } from './ui'

export function TaskForm({
  projects,
  codexModels,
  modelsLoaded,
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
  modelsLoaded?: boolean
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
  const effectiveModelsLoaded = modelsLoaded ?? codexModels.length > 0
  const [savedFormModel] = useState(() => (task ? undefined : loadUiPreferences().taskFormModelId))
  const [draft, setDraft] = useState<TaskDraft>(() => ({
    title: task?.title ?? '',
    description: task?.description ?? '',
    projectId: task?.projectId ?? initialProject ?? projects[0]?.id ?? '',
    targetBranch: task?.targetBranch,
    modelId: task?.modelId ?? (effectiveModelsLoaded ? resolveAvailableModel(savedFormModel, codexModels).model : 'default'),
    urgency: task?.urgency ?? 'normal',
    checklist: task?.checklist.map((item) => ({ ...item })) ?? [],
    attachments: task?.attachments?.map((file) => ({ ...file })) ?? [],
  }))
  const pendingSavedModelRef = useRef<string | undefined>(task ? undefined : savedFormModel)
  const [checklistOpen, setChecklistOpen] = useState(() => (task?.checklist.length ?? 0) > 0)
  const [attachmentsOpen, setAttachmentsOpen] = useState(() => (task?.attachments?.length ?? 0) > 0)
  const [error, setError] = useState('')
  const [branchInfo, setBranchInfo] = useState<{ key: string; value?: GitBranches; error?: string }>()
  const [branchRefresh, setBranchRefresh] = useState(0)
  const [branchConfirmed, setBranchConfirmed] = useState(false)
  const form = useRef<HTMLFormElement>(null)
  const lockedProject = task && isTaskProjectLocked(task) ? taskProject(task, projects) : undefined
  const selectedProject = lockedProject ?? projects.find((p) => p.id === draft.projectId)
  const branchLocked = !!lockedProject && task?.targetBranch !== undefined
  const branchKey = `${draft.projectId}\0${selectedProject?.path ?? ''}`
  const branches = branchInfo?.key === branchKey ? branchInfo.value : undefined
  const branchesLoading = !branches && !(branchInfo?.key === branchKey && branchInfo.error)
  useEffect(() => {
    let active = true
    setBranchInfo({ key: branchKey })
    const projectId = draft.projectId
    const endpoint = `/api/projects/${encodeURIComponent(projectId)}/git/branches${task?.projectId === projectId ? `?taskId=${encodeURIComponent(task.id)}` : ''}`
    const request = selectedProject?.path ? serviceRequest(endpoint) : Promise.resolve({ state: 'non_git', currentBranch: null, branches: [] })
    void request.then((value) => {
      if (!active) return
      const info = value as GitBranches
      setBranchInfo({ key: branchKey, value: info })
      setDraft((current) => {
        if (info.state === 'non_git') return current
        if (current.targetBranch !== undefined) return current
        // 新任务默认当前分支；旧任务还需人工勾选确认，不能只靠默认值绑定。
        return { ...current, targetBranch: info.currentBranch && info.branches.includes(info.currentBranch) ? info.currentBranch : undefined }
      })
    }).catch((error) => {
      if (active) setBranchInfo({ key: branchKey, error: error instanceof Error ? error.message : '无法读取分支信息，请检查项目目录和 Git 状态。' })
    })
    return () => { active = false }
  }, [branchKey, branchRefresh, draft.projectId, selectedProject?.path, task?.id, task?.projectId, task?.targetBranch, branchLocked])
  useEffect(() => {
    if (task || !effectiveModelsLoaded) return
    const pending = pendingSavedModelRef.current
    if (pending !== undefined) {
      pendingSavedModelRef.current = undefined
      const resolved = resolveAvailableModel(pending, codexModels)
      setDraft((current) => (current.modelId === resolved.model ? current : { ...current, modelId: resolved.model }))
      if (resolved.missingModel) {
        saveUiPreferences({ taskFormModelId: undefined })
      }
      return
    }
    if (draft.modelId !== 'default' && !codexModels.some((m) => m.id === draft.modelId)) {
      setDraft((current) => ({ ...current, modelId: 'default' }))
      const currentSaved = loadUiPreferences().taskFormModelId
      if (currentSaved === draft.modelId) {
        saveUiPreferences({ taskFormModelId: undefined })
      }
    }
  }, [task, effectiveModelsLoaded, codexModels, draft.modelId])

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
    if (branchesLoading) {
      setError('正在读取分支信息，请稍后再保存。')
      return
    }
    if (branchInfo?.error) {
      setError(branchInfo.error)
      return
    }
    if ((branches?.state === 'ready' && !draft.targetBranch) || (draft.targetBranch !== undefined && !branches?.branches.includes(draft.targetBranch) && !branchLocked)) {
      setError('请选择有效的已有本地分支后保存；不会自动切换或创建分支。')
      return
    }
    if (task && task.targetBranch === undefined && draft.targetBranch !== undefined && !branchConfirmed) {
      setError('请明确确认旧任务的目标分支后保存。')
      return
    }
    if (!draft.title.trim()) {
      setError('请输入任务标题，标题不能只有空格。')
      return
    }
    if (draft.checklist.some((item) => !item.text.trim())) {
      setChecklistOpen(true)
      setError('验收条件不能为空，请填写内容或移除空白项。')
      return
    }
    if (!task) {
      saveUiPreferences({ taskFormModelId: draft.modelId })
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
                  <select required disabled={!!lockedProject} value={draft.projectId} onChange={(e) => {
                    setDraft((current) => ({ ...current, projectId: e.target.value, targetBranch: undefined }))
                    setBranchConfirmed(false)
                    setError('')
                  }}>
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

              <div className="field">
                <div className="field-label-row">
                  <label htmlFor="task-target-branch">目标分支</label>
                  <button type="button" className="text-button model-refresh-button" disabled={branchesLoading} onClick={() => setBranchRefresh((value) => value + 1)}>
                    <RefreshCw size={11} />刷新分支
                  </button>
                </div>
                {branchesLoading && <span className="field-caption" role="status">正在读取 Git 分支…</span>}
                {branchInfo?.key === branchKey && branchInfo.error && <span className="form-error" role="alert">{branchInfo.error}</span>}
                {branches && branches.state !== 'non_git' && <>
                  <span className="field-caption">当前分支：{branches.currentBranch ?? '分离 HEAD'}</span>
                  <div className="select-wrap">
                    <select id="task-target-branch" disabled={branchLocked} value={draft.targetBranch ?? ''} onChange={(e) => { set('targetBranch', e.target.value || undefined); setBranchConfirmed(false) }}>
                      <option value="">请选择已有本地分支</option>
                      {draft.targetBranch && !branches.branches.includes(draft.targetBranch) && <option value={draft.targetBranch}>{draft.targetBranch}（已删除或不可用）</option>}
                      {branches.branches.map((branch) => <option key={branch} value={branch}>{branch}</option>)}
                    </select>
                    <ChevronDown size={14} />
                  </div>
                  {draft.targetBranch && !branches.branches.includes(draft.targetBranch) && <span className="form-error" role="alert">目标分支不存在或已删除，执行将被阻止。请人工恢复分支或调整未执行任务设置。</span>}
                  {branches.state === 'unborn' && <span className="field-caption">当前分支尚无提交。可保存需求；执行前请人工准备已有提交的分支并确认任务设置。</span>}
                  {branches.state === 'detached' && <span className="field-caption">当前处于分离 HEAD。可选择目标分支保存；执行前必须人工切换到该分支。</span>}
                  {draft.targetBranch && branches.currentBranch && draft.targetBranch !== branches.currentBranch && <span className="field-caption">当前分支与目标分支不同，执行前请人工切换。</span>}
                  {branchLocked && <span className="field-caption locked-caption"><Lock size={11} />已开始任务的目标分支已锁定，需换分支时请另建任务。</span>}
                  {task && task.targetBranch === undefined && draft.targetBranch && <label className="field-caption">
                    <input type="checkbox" checked={branchConfirmed} onChange={(e) => setBranchConfirmed(e.target.checked)} />
                    我已确认将旧任务绑定到所选目标分支
                  </label>}
                  <span className="field-caption">仅绑定已有本地分支，不自动切换分支或创建 worktree。</span>
                </>}
                {branches?.state === 'non_git' && <span className="field-caption">{draft.targetBranch ? `任务绑定「${draft.targetBranch}」，但目录已不是 Git 仓库，执行将被阻止。` : '非 Git 项目，无需选择分支。'}</span>}
                {branches?.state === 'non_git' && draft.targetBranch && !branchLocked && <button type="button" className="text-button" onClick={() => set('targetBranch', undefined)}>确认改为非 Git 任务，清除分支绑定</button>}
              </div>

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

              <div className="field">
                <span className="field-label-row">
                  <label htmlFor="task-default-model" className="field-label-main">默认执行模型</label>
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
                  <select
                    id="task-default-model"
                    value={draft.modelId}
                    onChange={(e) => {
                      const nextModelId = e.target.value
                      pendingSavedModelRef.current = undefined
                      set('modelId', nextModelId)
                      if (!task) saveUiPreferences({ taskFormModelId: nextModelId })
                    }}
                  >
                    <option value="default">
                      跟随默认{codexModels.find((m) => m.isDefault) ? `（${codexModels.find((m) => m.isDefault)!.name}）` : ''}
                    </option>
                    {codexModels.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name}{m.isDefault ? '（默认）' : ''}
                      </option>
                    ))}
                    {draft.modelId !== 'default' && !codexModels.some((m) => m.id === draft.modelId) && (
                      <option value={draft.modelId}>
                        {modelLabel(draft.modelId, codexModels)}
                        {effectiveModelsLoaded && !isLegacyPlaceholderModel(draft.modelId) ? '（当前不可用）' : ''}
                      </option>
                    )}
                  </select>
                  <ChevronDown size={14} />
                </div>
                {effectiveModelsLoaded && draft.modelId !== 'default' && !isLegacyPlaceholderModel(draft.modelId) && !codexModels.some((m) => m.id === draft.modelId) && (
                  <span className="field-caption">当前预设模型不在可用列表中，建议切换为其他可用模型或跟随默认。</span>
                )}
                {modelsLoading && codexModels.length === 0 && (
                  <span className="field-caption">正在从本机 Codex 读取模型…</span>
                )}
                {!modelsLoading && modelsError && (
                  <span className="field-caption">模型读取失败：{modelsError}</span>
                )}
              </div>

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
