import { useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronDown, Copy, Eye, Play, RefreshCw, ShieldAlert, Square, Terminal } from 'lucide-react'
import { BoardRequestError, serviceRequest } from './api'
import { selectExecutionRun } from './execution-overview'
import { EvidenceStatus } from './components/EvidenceStatus'
import { usePageVisible } from './hooks/usePageVisible'
import { isSseLive, onServerEvent } from './sse'
import { isLegacyPlaceholderModel, type Project, type Task } from './data'
import { CODEX_PERMISSIONS, CODEX_RUN_LABELS, reasoningEffortLabel, type CodexApproval, type CodexModel, type CodexPermission, type CodexPromptPreview, type CodexRun, type CodexRunStatus, type CodexStart } from './codex-types'
import { REVIEW_PRIORITY, type CodeReviewRun } from './supervisor-types'
import {
  loadUiPreferences,
  resolveAvailableModel,
  resolveAvailableReasoningEffort,
  saveUiPreferences,
  type RememberedCodexConfig,
} from './ui-preferences'

export interface CodexStatusSummary {
  count: number
  liveStatus?: CodexRunStatus
  hasPendingApproval: boolean
}

const live = (run: CodexRun) => ['queued', 'starting', 'running', 'waiting_approval', 'disconnected'].includes(run.status)
const initialTaskModel = (modelId: string) => modelId && !isLegacyPlaceholderModel(modelId) ? modelId : 'default'
const MAX_FOLLOWUP_MESSAGE_LENGTH = 10_000
function formatCountdown(target?: number, now = Date.now()) {
  if (!target) return ''
  const remain = Math.max(0, Math.ceil((target - now) / 1000))
  const m = Math.floor(remain / 60)
  const s = remain % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

export function CodexPanel({
  task,
  project,
  initialModels = [],
  initialModelsLoaded,
  onModelsLoaded,
  actionContainer = null,
  onStatusSummary,
  active = true,
  reviewFeedback,
}: {
  active?: boolean
  reviewFeedback?: { id: string; text: string }
  task: Task
  project?: Project
  initialModels?: CodexModel[]
  initialModelsLoaded?: boolean
  onModelsLoaded?: (models: CodexModel[]) => void
  actionContainer?: HTMLDivElement | null
  onStatusSummary?: (summary: CodexStatusSummary) => void
}) {
  const pageVisible = usePageVisible()
  const formId = useId()
  const [initialCodexPrefs] = useState(() => loadUiPreferences().codexConfig)
  const initialTaskDefaultModel = initialTaskModel(task.modelId)
  const initialUseSavedModel = Boolean(
    initialCodexPrefs && (initialTaskDefaultModel === 'default' || initialCodexPrefs.lastTaskId === task.id),
  )
  const initialCandidateModel = initialUseSavedModel ? initialCodexPrefs!.model : initialTaskDefaultModel
  const initialCandidateEffort = initialCodexPrefs?.reasoningEffort ?? ''
  const [runs, setRuns] = useState<CodexRun[]>([])
  const [selected, setSelected] = useState('')
  const [models, setModels] = useState<CodexModel[]>(initialModels)
  const [modelsLoaded, setModelsLoaded] = useState<boolean>(() => initialModelsLoaded ?? initialModels.length > 0)
  const [model, setModel] = useState(() => (
    (initialModelsLoaded ?? initialModels.length > 0)
      ? resolveAvailableModel(initialCandidateModel, initialModels).model
      : 'default'
  ))
  const [reasoningEffort, setReasoningEffort] = useState(() => {
    if (!(initialModelsLoaded ?? initialModels.length > 0)) return ''
    const resolvedModel = resolveAvailableModel(initialCandidateModel, initialModels).model
    return resolveAvailableReasoningEffort(initialCandidateEffort, resolvedModel, initialModels)
  })
  const [modelFallbackNotice, setModelFallbackNotice] = useState(() => {
    if (!(initialModelsLoaded ?? initialModels.length > 0)) return ''
    const { missingModel } = resolveAvailableModel(initialCandidateModel, initialModels)
    return missingModel ? `上次配置的模型「${missingModel}」当前不可用，已自动切换为默认模型。` : ''
  })
  const [permission, setPermission] = useState<CodexPermission>(() => initialCodexPrefs?.permission ?? 'read-only')
  const [approval, setApproval] = useState<CodexApproval>(() => initialCodexPrefs?.approval ?? 'never')
  const [fullAccess, setFullAccess] = useState(false)
  const [continuing, setContinuing] = useState(false)
  const [includeComments, setIncludeComments] = useState<boolean>(() => initialCodexPrefs?.includeComments ?? false)
  const [includeTextAttachments, setIncludeTextAttachments] = useState<boolean>(() => initialCodexPrefs?.includeTextAttachments ?? false)
  const [previewOpen, setPreviewOpen] = useState(false)
  const [previewData, setPreviewData] = useState<CodexPromptPreview | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState('')
  const [message, setMessage] = useState('')
  const [attempt, setAttempt] = useState<CodexStart>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [loaded, setLoaded] = useState(false)
  const [copiedThread, setCopiedThread] = useState(false)
  const [nowTick, setNowTick] = useState(() => Date.now())
  const [sseLive, setSseLive] = useState(() => isSseLive())
  const writing = useRef(false)
  const mounted = useRef(true)
  const generation = useRef(0)
  const hasSavedCodexConfigRef = useRef(Boolean(initialCodexPrefs))
  const prevTaskKeyRef = useRef(`${task.id}\0${task.modelId}`)
  const pendingModelPrefsRef = useRef<{
    model: string
    reasoningEffort: string
    fromSaved: boolean
  } | null>({
    model: initialCandidateModel,
    reasoningEffort: initialCandidateEffort,
    fromSaved: initialUseSavedModel,
  })
  const endpoint = `/api/tasks/${encodeURIComponent(task.id)}/codex/runs`
  const current = runs.find((run) => run.id === selected) ?? selectExecutionRun(runs)
  const currentId = current?.id
  const currentPermission = current?.requested.permission
  const currentApproval = current?.requested.approval
  const activeRun = runs.find(live)
  const hasLive = Boolean(activeRun)
  const canStart = loaded && !hasLive && ['todo', 'in_progress'].includes(task.status) && !!project?.path
  const selectedModel = models.find((entry) => model === 'default' ? entry.isDefault : entry.id === model)
  const supportedEfforts = selectedModel?.supportedReasoningEfforts ?? []
  const selectedEffort = supportedEfforts.some((option) => option.reasoningEffort === reasoningEffort) ? reasoningEffort : ''
  const effectiveEffort = continuing && current ? current.requested.reasoningEffort : selectedEffort

  const persistCodexConfig = (overrides: Partial<RememberedCodexConfig>) => {
    hasSavedCodexConfigRef.current = true
    const pending = pendingModelPrefsRef.current
    const next: RememberedCodexConfig = {
      model: overrides.model ?? (pending ? pending.model : model),
      reasoningEffort: overrides.reasoningEffort ?? (pending ? pending.reasoningEffort : reasoningEffort),
      permission: overrides.permission ?? permission,
      approval: overrides.approval ?? approval,
      includeComments: overrides.includeComments ?? includeComments,
      includeTextAttachments: overrides.includeTextAttachments ?? includeTextAttachments,
      lastTaskId: task.id,
    }
    saveUiPreferences({ codexConfig: next })
  }

  const reload = async () => {
    const request = ++generation.current
    const value = await serviceRequest(endpoint) as { runs: CodexRun[] }
    if (mounted.current && request === generation.current) { setRuns(value.runs); setLoaded(true) }
    return value.runs
  }
  useEffect(() => {
    onStatusSummary?.({
      count: runs.length,
      liveStatus: activeRun?.status,
      hasPendingApproval: runs.some((run) => run.pendingApprovals.length > 0),
    })
  }, [runs, activeRun?.status, onStatusSummary])
  useEffect(() => {
    if (initialModelsLoaded) {
      setModels(initialModels)
      setModelsLoaded(true)
    } else if (initialModels.length > 0 && models.length === 0) {
      setModels(initialModels)
      setModelsLoaded(true)
    }
  }, [initialModels, initialModelsLoaded, models.length])
  useEffect(() => {
    const nextKey = `${task.id}\0${task.modelId}`
    if (nextKey === prevTaskKeyRef.current) return
    prevTaskKeyRef.current = nextKey
    const saved = loadUiPreferences().codexConfig
    const taskModel = initialTaskModel(task.modelId)
    const fromSaved = Boolean(saved && (taskModel === 'default' || saved.lastTaskId === task.id))
    const candidateModel = fromSaved ? saved!.model : taskModel
    const candidateEffort = saved?.reasoningEffort ?? ''
    if (modelsLoaded) {
      pendingModelPrefsRef.current = null
      const resolved = resolveAvailableModel(candidateModel, models)
      const validEffort = resolveAvailableReasoningEffort(candidateEffort, resolved.model, models)
      setModel(resolved.model)
      setReasoningEffort(validEffort)
      setModelFallbackNotice(resolved.missingModel ? `上次配置的模型「${resolved.missingModel}」当前不可用，已自动切换为默认模型。` : '')
    } else {
      pendingModelPrefsRef.current = { model: candidateModel, reasoningEffort: candidateEffort, fromSaved }
      setModel('default')
      setReasoningEffort('')
      setModelFallbackNotice('')
    }
  }, [task.id, task.modelId, modelsLoaded, models])
  useEffect(() => {
    if (!modelsLoaded) return
    const pending = pendingModelPrefsRef.current
    if (pending) {
      pendingModelPrefsRef.current = null
      const resolved = resolveAvailableModel(pending.model, models)
      const validEffort = resolveAvailableReasoningEffort(pending.reasoningEffort, resolved.model, models)
      setModel(resolved.model)
      setReasoningEffort(validEffort)
      setModelFallbackNotice(resolved.missingModel ? `上次配置的模型「${resolved.missingModel}」当前不可用，已自动切换为默认模型。` : '')
      if (pending.fromSaved && (resolved.model !== pending.model || validEffort !== pending.reasoningEffort)) {
        const currentSaved = loadUiPreferences().codexConfig
        if (currentSaved) {
          saveUiPreferences({
            codexConfig: {
              ...currentSaved,
              model: resolved.model,
              reasoningEffort: validEffort,
            },
          })
        }
      }
      return
    }
    if (model !== 'default' && !models.some((entry) => entry.id === model)) {
      setModelFallbackNotice(`所选模型「${model}」已不在当前可用列表中，已自动切换为默认模型。`)
      setModel('default')
      setReasoningEffort('')
      const currentSaved = loadUiPreferences().codexConfig
      if (currentSaved && currentSaved.model === model) {
        saveUiPreferences({ codexConfig: { ...currentSaved, model: 'default', reasoningEffort: '' } })
      }
      return
    }
    if (reasoningEffort && !selectedEffort) {
      setReasoningEffort('')
      const currentSaved = loadUiPreferences().codexConfig
      if (currentSaved && currentSaved.reasoningEffort === reasoningEffort) {
        saveUiPreferences({ codexConfig: { ...currentSaved, reasoningEffort: '' } })
      }
    }
  }, [modelsLoaded, models, model, reasoningEffort, selectedEffort])
  useEffect(() => {
    if (!currentId || !currentPermission || !currentApproval || hasSavedCodexConfigRef.current) return
    setPermission(currentPermission)
    setApproval(currentApproval)
    setFullAccess(false)
  }, [currentId, currentPermission, currentApproval])
  useEffect(() => {
    if (!active || !pageVisible || !project?.path || models.length > 0) return
    let pending = true
    void serviceRequest(`/api/projects/${encodeURIComponent(task.projectId)}/codex/models?taskId=${encodeURIComponent(task.id)}`)
      .then((value) => {
        if (!pending) return
        const next = (value as { models: CodexModel[] }).models
        setModels(next)
        setModelsLoaded(true)
        onModelsLoaded?.(next)
      })
      .catch(() => { /* 详情页静默跳过，用户仍可点刷新模型查看原因。 */ })
    return () => { pending = false }
  }, [project?.path, task.projectId, task.id, active, pageVisible, models.length, onModelsLoaded])
  useEffect(() => onServerEvent('status', ({ live }) => setSseLive(live)), [])
  useEffect(() => {
    mounted.current = true
    const sync = () => { if (pageVisible && !writing.current) void reload().catch((error) => { if (mounted.current) setError(error.message) }) }
    sync()
    const unsubscribe = onServerEvent('codex', (event) => {
      if (!event.taskId || event.taskId === task.id) sync()
    })
    const timer = active && pageVisible ? setInterval(sync, sseLive ? 15_000 : 3_000) : undefined
    return () => { mounted.current = false; generation.current++; unsubscribe(); clearInterval(timer) }
  }, [endpoint, task.id, sseLive, active, pageVisible])
  useEffect(() => {
    if (!active || !pageVisible || !current?.earliestStartAt || current.status !== 'queued') return
    setNowTick(Date.now())
    const timer = setInterval(() => setNowTick(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [current?.earliestStartAt, current?.status, active, pageVisible])
  const perform = async (action: () => Promise<unknown>) => {
    if (writing.current) return
    writing.current = true; setBusy(true); setError(''); generation.current++
    try { await action(); await reload() }
    catch (error) { if (mounted.current) setError(error instanceof Error ? error.message : 'Codex 操作失败。') }
    finally { writing.current = false; if (mounted.current) setBusy(false) }
  }
  const humanCommentCount = task.activity.filter((ev) => ev.kind === 'comment' && ev.source?.kind !== 'agent').length
  const textAttachmentCount = (task.attachments ?? []).filter((file) => /\.(txt|md|log|csv|json)$/i.test(file.name)).length
  const imageAttachmentCount = (task.attachments ?? []).filter((file) => file.mimeType.startsWith('image/')).length
  const effectiveIncludeComments = humanCommentCount > 0 && includeComments
  const effectiveIncludeTextAttachments = textAttachmentCount > 0 && includeTextAttachments

  useEffect(() => {
    if (!previewOpen || continuing) return
    let active = true
    setPreviewLoading(true)
    setPreviewError('')
    void serviceRequest(`/api/tasks/${encodeURIComponent(task.id)}/codex/prompt-preview`, 'POST', {
      includeComments: effectiveIncludeComments,
      includeTextAttachments: effectiveIncludeTextAttachments,
    })
      .then((value) => { if (active) setPreviewData(value as CodexPromptPreview) })
      .catch((err) => { if (active) setPreviewError(err instanceof Error ? err.message : '无法加载提示词预览。') })
      .finally(() => { if (active) setPreviewLoading(false) })
    return () => { active = false }
  }, [previewOpen, continuing, task.id, task.version, effectiveIncludeComments, effectiveIncludeTextAttachments])

  const start = () => perform(async () => {
    const resolvedFreshModel = modelsLoaded ? resolveAvailableModel(model, models).model : model
    const effectiveModel = continuing && current ? current.requested.model : resolvedFreshModel
    const body: CodexStart = attempt ?? {
      operationId: crypto.randomUUID(), expectedVersion: task.version ?? 1,
      model: effectiveModel,
      ...(effectiveEffort ? { reasoningEffort: effectiveEffort } : {}),
      permission,
      approval,
      fullAccessConfirmed: fullAccess,
      ...(continuing && current
        ? { parentRunId: current.id, message: message.trim() }
        : {
          ...(effectiveIncludeComments ? { includeComments: true } : {}),
          ...(effectiveIncludeTextAttachments ? { includeTextAttachments: true } : {}),
        }),
    }
    if (!continuing) {
      persistCodexConfig({ model: resolvedFreshModel, reasoningEffort: selectedEffort })
    } else {
      persistCodexConfig({ permission, approval })
    }
    setAttempt(body)
    try {
      const run = await serviceRequest(endpoint, 'POST', body) as CodexRun
      if (mounted.current) { setAttempt(undefined); setSelected(run.id); setMessage(''); setContinuing(false); setFullAccess(false) }
    } catch (error) {
      if (error instanceof BoardRequestError && error.status < 500) setAttempt(undefined)
      else {
        const records = await reload().catch(() => [])
        if (records.some((run) => run.id === body.operationId)) { setAttempt(undefined); setSelected(body.operationId); return }
        throw new Error('启动结果未知。请点「重试相同请求」核对，系统会复用操作 ID，避免重复创建会话。')
      }
      throw error
    }
  })
  const action = (name: string, body: unknown = {}) => perform(() => serviceRequest(`/api/codex/runs/${current!.id}/${name}`, 'POST', body))
  const importReview = () => perform(async () => {
    const { reviews } = await serviceRequest(`/api/tasks/${encodeURIComponent(task.id)}/reviews`) as { reviews: CodeReviewRun[] }
    if (!mounted.current) return
    const latest = reviews[0]
    const decision = [...task.activity].reverse().find((event) => event.kind === 'review' && event.source?.kind !== 'agent')
    let conclusion = ''
    if (latest?.status === 'completed' && latest.report) {
      const report = latest.report
      conclusion = [
        `审查结论：${report.verdict === 'pass' ? '通过' : report.verdict === 'needs_evidence' ? '待补充依据（不代表代码返工）' : '需修改'}（审查记录 ${latest.id}）`,
        latest.contentEvidence && `内容版本 ${latest.contentEvidence.version.slice(0, 12)}；${latest.evidenceCheck?.reason ?? '当前适用性待核对'}。以上为原报告结论，请先核对内容版本。`,
        report.summary,
        ...(report.evidenceRequests ?? []).map((request) => `待补依据：${request}`),
        ...report.findings.map((finding, index) => [
          `${index + 1}. [P${REVIEW_PRIORITY[finding.severity]}] ${finding.issue}`,
          (finding.file || finding.line) && `位置：${[finding.file, finding.line].filter(Boolean).join(':')}`,
          finding.reason && `原因：${finding.reason}`,
          finding.impact && `影响：${finding.impact}`,
          `建议：${finding.suggestion}`,
          finding.verification && `建议验证：${finding.verification}`,
        ].filter(Boolean).join('\n')),
        report.verificationNotes && `验证覆盖观察：${report.verificationNotes}`,
        report.limitations && `审查限制：${report.limitations}`,
      ].filter(Boolean).join('\n\n')
    }
    if (decision && (!latest || decision.createdAt > latest.updatedAt)) {
      conclusion = [`人工审查结论：\n${decision.text}`, conclusion].filter(Boolean).join('\n\n')
    }
    if (!conclusion) {
      throw new Error('暂无可带入的已完成审查结论，请先在「代码审查」页核对最新记录。')
    }
    if (message.includes(conclusion)) return
    const next = message.trim() ? `${message}\n\n${conclusion}` : conclusion
    if (next.length > MAX_FOLLOWUP_MESSAGE_LENGTH) {
      throw new Error(`带入后补充消息将超过 ${MAX_FOLLOWUP_MESSAGE_LENGTH} 字，请精简已有内容或手动摘录审查结论；当前输入已保留。`)
    }
    setMessage(next)
  })
  const importedFeedback = useRef('')
  useEffect(() => {
    if (!reviewFeedback || !loaded || importedFeedback.current === reviewFeedback.id) return
    importedFeedback.current = reviewFeedback.id
    if (!canStart || !current?.threadId || live(current) || attempt || busy) {
      setError('当前会话不可续聊；行内反馈保留在任务详情中，请恢复可续聊状态后重新填入。')
      return
    }
    const next = message.trim() ? `${message}\n\n${reviewFeedback.text}` : reviewFeedback.text
    if (next.length > MAX_FOLLOWUP_MESSAGE_LENGTH) { setError('补充消息超过 10000 字，原输入和行内反馈均已保留。'); return }
    setMessage(next); setContinuing(true); setFullAccess(false); setError('')
  }, [reviewFeedback, loaded, canStart, current, attempt, busy, message])
  const submitDisabled = busy || (!attempt && (!canStart || (permission === 'danger-full-access' && !fullAccess) || (continuing && !message.trim())))
  const submitButton = (
    <button type="submit" form={formId} className="button primary" disabled={submitDisabled}>
      <Play size={14} />
      {attempt ? '重试相同请求' : continuing ? '发送并继续会话' : '启动 Codex 执行'}
    </button>
  )

  return (
    <section className="codex-workspace" aria-label="Codex 执行">
      {error && <p className="form-error codex-error-banner" role="alert">{error}</p>}

      {/* 1. 执行配置卡片 */}
      <div className="detail-card codex-config-card">
        <div className="detail-card-header">
          <div className="detail-card-title">
            <Play size={15} />
            <h4>执行参数配置</h4>
          </div>
          <div className="detail-card-tools">
            <button
              type="button"
              className="text-button inline-tool-btn"
              disabled={busy || !project?.path}
              onClick={() => void perform(async () => {
                const value = await serviceRequest(`/api/projects/${encodeURIComponent(task.projectId)}/codex/models?taskId=${encodeURIComponent(task.id)}&refresh=1`) as { models: CodexModel[] }
                if (mounted.current) { setModels(value.models); setModelsLoaded(true); onModelsLoaded?.(value.models) }
              })}
            >
              <RefreshCw size={12} />刷新模型
            </button>
            <button type="button" className="text-button inline-tool-btn" disabled={busy} onClick={() => void perform(async () => {})}>
              <RefreshCw size={12} />刷新记录
            </button>
          </div>
        </div>

        <form id={formId} onSubmit={(event) => { event.preventDefault(); void start() }}>
          <fieldset disabled={busy || !!attempt || !canStart} className="codex-controls">
            {current?.threadId && !live(current) && (
              <label className="codex-continue-toggle">
                <input
                  type="checkbox"
                  checked={continuing}
                  onChange={(event) => { setContinuing(event.target.checked); setFullAccess(false) }}
                />
                <div>
                  <strong>继续当前选中的历史会话</strong>
                  <span>沿用模型（{current.requested.model}）与思考强度（{reasoningEffortLabel(current.requested.reasoningEffort)}）；本轮执行权限和审批策略可在下方调整</span>
                </div>
              </label>
            )}

            <div className="codex-param-grid">
              {!continuing && (
                <>
                  <label className="field">
                    <span>实际模型</span>
                    <div className="select-wrap">
                      <select
                        aria-label="实际模型"
                        value={model}
                        onChange={(event) => {
                          const nextModel = event.target.value
                          pendingModelPrefsRef.current = null
                          setModelFallbackNotice('')
                          setModel(nextModel)
                          setReasoningEffort('')
                          persistCodexConfig({ model: nextModel, reasoningEffort: '' })
                        }}
                      >
                        <option value="default">跟随 Codex 默认模型{models.find((entry) => entry.isDefault) ? `（${models.find((entry) => entry.isDefault)!.name}）` : ''}</option>
                        {models.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}{entry.isDefault ? '（默认）' : ''}</option>)}
                      </select>
                      <ChevronDown size={14} />
                    </div>
                    {modelFallbackNotice && <span className="field-caption" role="status">{modelFallbackNotice}</span>}
                  </label>

                  <label className="field">
                    <span>思考强度</span>
                    <div className="select-wrap">
                      <select
                        value={selectedEffort}
                        disabled={supportedEfforts.length === 0}
                        onChange={(event) => {
                          const nextEffort = event.target.value
                          pendingModelPrefsRef.current = null
                          setReasoningEffort(nextEffort)
                          persistCodexConfig({ reasoningEffort: nextEffort })
                        }}
                      >
                        <option value="">跟随 Codex 配置</option>
                        {supportedEfforts.map((option) => <option key={option.reasoningEffort} value={option.reasoningEffort} title={option.description}>{reasoningEffortLabel(option.reasoningEffort)}</option>)}
                      </select>
                      <ChevronDown size={14} />
                    </div>
                    {supportedEfforts.length === 0 && <span className="field-caption">点右上角「刷新模型」加载可用档位</span>}
                  </label>
                </>
              )}

              <label className="field">
                <span>执行权限</span>
                <div className="select-wrap">
                  <select
                    value={permission}
                    onChange={(event) => {
                      const nextPermission = event.target.value as CodexPermission
                      setPermission(nextPermission)
                      setFullAccess(false)
                      persistCodexConfig({ permission: nextPermission })
                    }}
                  >
                    {Object.entries(CODEX_PERMISSIONS).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
                  </select>
                  <ChevronDown size={14} />
                </div>
              </label>

              <label className="field">
                <span>审批策略</span>
                <div className="select-wrap">
                  <select
                    value={approval}
                    onChange={(event) => {
                      const nextApproval = event.target.value as CodexApproval
                      setApproval(nextApproval)
                      persistCodexConfig({ approval: nextApproval })
                    }}
                  >
                    <option value="never">禁止提权（越界操作自动拒绝）</option>
                    <option value="on-request">按需向人工申请审批</option>
                  </select>
                  <ChevronDown size={14} />
                </div>
              </label>
            </div>

            {imageAttachmentCount > 0 && <p className="field-caption">任务图片 {imageAttachmentCount} 张将自动附带到本轮执行（首次及续聊均附带）。</p>}
            {!continuing && (
              <div className="codex-context-checks">
                <label className="codex-check">
                  <input
                    type="checkbox"
                    checked={effectiveIncludeComments}
                    disabled={humanCommentCount === 0}
                    onChange={(event) => {
                      const checked = event.target.checked
                      setIncludeComments(checked)
                      persistCodexConfig({ includeComments: checked })
                    }}
                  />
                  <span>附带最近人工评论（{humanCommentCount} 条）</span>
                </label>
                <label className="codex-check">
                  <input
                    type="checkbox"
                    checked={effectiveIncludeTextAttachments}
                    disabled={textAttachmentCount === 0}
                    onChange={(event) => {
                      const checked = event.target.checked
                      setIncludeTextAttachments(checked)
                      persistCodexConfig({ includeTextAttachments: checked })
                    }}
                  />
                  <span>附带文本类附件正文（{textAttachmentCount} 个，限 UTF-8 文本）</span>
                </label>
              </div>
            )}

            {permission === 'danger-full-access' && (
              <label className="codex-check codex-warning">
                <input required type="checkbox" checked={fullAccess} onChange={(event) => setFullAccess(event.target.checked)} />
                <span>我明确允许本次全权限执行，理解其可修改项目外文件并访问网络。</span>
              </label>
            )}

            {continuing && (
              <div className="field codex-followup-field">
                <div className="field-label-row">
                  <label htmlFor={`${formId}-message`}>补充消息</label>
                  <button type="button" className="text-button inline-tool-btn" onClick={() => void importReview()}>
                    <Copy size={12} />带入审查结论
                  </button>
                </div>
                <textarea
                  id={`${formId}-message`}
                  required
                  maxLength={MAX_FOLLOWUP_MESSAGE_LENGTH}
                  rows={3}
                  value={message}
                  onChange={(event) => setMessage(event.target.value)}
                  placeholder="说明本轮需要继续处理的内容…"
                />
              </div>
            )}
          </fieldset>

          {!continuing && (
            <div className="codex-context-box">
              <button
                type="button"
                className="text-button inline-tool-btn codex-preview-toggle"
                onClick={() => setPreviewOpen((open) => !open)}
              >
                <Eye size={12} />
                {previewOpen ? '收起提示词预览' : '预览发送给 Codex 的完整提示词'}
              </button>
              {previewOpen && (
                <div className="codex-prompt-preview">
                  {previewLoading && <p className="field-caption">正在生成提示词预览…</p>}
                  {previewError && <p className="form-error">{previewError}</p>}
                  {!previewLoading && previewData && (
                    <>
                      <div className="codex-preview-meta">
                        <span>已附带评论：{previewData.includedComments} 条</span>
                        <span>已附带附件：{previewData.includedAttachments.length} 个</span>
                        {(previewData.imageAttachments?.length ?? 0) > 0 && <span>其中图片：{previewData.imageAttachments.length} 张（作为图片输入发送）</span>}
                        {previewData.skippedAttachments.length > 0 && (
                          <span>未附带：{previewData.skippedAttachments.join('、')}</span>
                        )}
                      </div>
                      <pre className="codex-prompt-preview-pre">{previewData.prompt}</pre>
                    </>
                  )}
                </div>
              )}
            </div>
          )}

          <div className="codex-launch-bar">
            <div className="codex-launch-hint">
              {!canStart && !attempt ? (
                <span className="hint-warn">
                  {hasLive ? '已有进行中或排队中的会话，请先在下方操作。' : '需设置项目目录，且任务处于「待办」或「进行中」。'}
                </span>
              ) : (
                <span>所有项目共用 3 个名额，同项目可并行；前两个可立即启动，之后间隔 3 分钟，满载释放名额后冷却 5 分钟。只读与工作区写入默认禁用网络。</span>
              )}
            </div>
            {actionContainer ? createPortal(submitButton, actionContainer) : submitButton}
          </div>
        </form>
      </div>

      {/* 2. 执行记录与输出卡片 */}
      {runs.length > 0 && current && (
        <div className="detail-card codex-record-card">
          <div className="codex-record-topbar">
            <div className="codex-record-select-wrap">
              <Terminal size={14} />
              <div className="select-wrap">
                <select
                  aria-label="选择执行记录"
                  value={current.id}
                  disabled={busy}
                  onChange={(event) => { setSelected(event.target.value); setContinuing(false); setFullAccess(false) }}
                >
                  {runs.map((run) => (
                    <option key={run.id} value={run.id}>
                      {new Date(run.createdAt).toLocaleString('zh-CN')} · {CODEX_RUN_LABELS[run.status]}
                    </option>
                  ))}
                </select>
                <ChevronDown size={13} />
              </div>
            </div>

            <div className="codex-record-badges">
              <span className={`codex-status-pill status-${current.status}`}>{CODEX_RUN_LABELS[current.status]}</span>
              <span className="codex-meta-chip">需求 v{current.taskVersion}</span>
              {current.status === 'queued' && current.queuePosition && (
                <span className="queue-pill">排队第 {current.queuePosition} 位</span>
              )}
            </div>

            <div className="codex-record-actions">
              {current.status === 'queued' && (
                <button type="button" className="button secondary compact-btn" disabled={busy} onClick={() => void action('stop')}>
                  <Square size={12} />取消排队
                </button>
              )}
              {['running', 'waiting_approval'].includes(current.status) && (
                <button type="button" className="button secondary compact-btn" disabled={busy || !current.turnId} onClick={() => void action('stop')}>
                  <Square size={12} />停止本轮
                </button>
              )}
              {current.threadId && ['disconnected', 'failed', 'interrupted', 'completed'].includes(current.status) && (
                <button type="button" className="button secondary compact-btn" disabled={busy} onClick={() => void action('refresh')}>
                  <RefreshCw size={12} />同步历史
                </button>
              )}
            </div>
          </div>

          {current.status === 'queued' && (
            <div className="codex-queue-notice">
              <p>{current.queueReason ?? '等待全局执行名额和启动间隔满足后自动开始。'}</p>
              {current.earliestStartAt && <p>预计冷却倒计时：<strong>{formatCountdown(current.earliestStartAt, nowTick)}</strong></p>}
            </div>
          )}

          {current.pendingApprovals.map((entry) => (
            <div key={entry.id} className="codex-warning codex-approval-box">
              <div className="codex-approval-head">
                <ShieldAlert size={15} />
                <strong>等待人工审批 · {entry.method}</strong>
              </div>
              <pre>{entry.details}</pre>
              <p>允许仅作用于本次请求，可能扩大当前访问范围。</p>
              <div className="workflow-actions">
                <button type="button" className="button secondary" disabled={busy} onClick={() => void action('approval', { approvalId: entry.id, approved: false })}>拒绝</button>
                <button type="button" className="button danger" disabled={busy} onClick={() => void action('approval', { approvalId: entry.id, approved: true })}>允许本次</button>
              </div>
            </div>
          ))}

          {current.error && <p className="form-error">{current.error}</p>}
          {current.evidenceError && <p className="field-caption">{current.evidenceError}</p>}
          {(current.evidenceStart || current.evidenceEnd) && <details className="evidence-policy"><summary>本轮内容版本依据</summary><EvidenceStatus key={current.id} taskId={task.id} evidence={current.evidenceEnd ?? current.evidenceStart} label={current.evidenceEnd ? '本轮结束内容' : '本轮开始内容（没有可靠结束快照）'} /></details>}

          <div className="codex-meta-strip">
            <span><strong>请求</strong> {current.requested.model} · {reasoningEffortLabel(current.requested.reasoningEffort)} · {CODEX_PERMISSIONS[current.requested.permission]}</span>
            <span><strong>实效</strong> {current.effective ? `${current.effective.model} · ${current.effective.sandbox.type} · ${current.effective.approval}` : '尚未确认'}</span>
            {current.threadId && (
              <span className="codex-thread-chip">
                <code>{current.threadId.slice(0, 14)}…</code>
                <button
                  type="button"
                  className="text-button inline-tool-btn"
                  onClick={() => {
                    void navigator.clipboard.writeText(current.threadId!).then(() => {
                      if (!mounted.current) return
                      setCopiedThread(true)
                      setTimeout(() => { if (mounted.current) setCopiedThread(false) }, 1800)
                    }).catch(() => { if (mounted.current) setError('复制会话 ID 失败，请手动选择复制。') })
                  }}
                >
                  <Copy size={11} />{copiedThread ? '已复制' : '复制会话 ID'}
                </button>
              </span>
            )}
          </div>

          <div className="codex-output" aria-label="Codex 回复">
            <pre>{current.output || '尚无回复。执行完成不等于任务已通过审查或验收。'}</pre>
            {current.truncated && <p className="detail-empty">网页输出已截断，请到桌面版查看完整历史。</p>}
          </div>

          <div className="codex-details-row">
            <details>
              <summary>需求快照与权限详情</summary>
              <code className="codex-path">{current.cwd}</code>
              <pre>{current.prompt}</pre>
              <p>线程返回权限：</p>
              <pre>{JSON.stringify(current.effective ?? null, null, 2)}</pre>
              <p>本轮显式请求权限（非操作系统隔离实测）：</p>
              <pre>{JSON.stringify(current.turnPolicy ?? null, null, 2)}</pre>
            </details>
            <details>
              <summary>执行事件（{current.events.length} 条）</summary>
              <ol className="codex-events">
                {current.events.map((event, index) => (
                  <li key={index}>
                    <time>{new Date(event.time).toLocaleTimeString('zh-CN')}</time>
                    <pre>{event.text}</pre>
                  </li>
                ))}
              </ol>
            </details>
          </div>
        </div>
      )}
    </section>
  )
}
