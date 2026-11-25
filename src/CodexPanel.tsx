import { useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronDown, Play, RefreshCw, Square } from 'lucide-react'
import { BoardRequestError, serviceRequest } from './api'
import { isLegacyPlaceholderModel, type Project, type Task } from './data'
import { CODEX_PERMISSIONS, CODEX_RUN_LABELS, reasoningEffortLabel, type CodexApproval, type CodexModel, type CodexPermission, type CodexRun, type CodexStart } from './codex-types'

const live = (run: CodexRun) => ['queued', 'starting', 'running', 'waiting_approval', 'disconnected'].includes(run.status)
const initialTaskModel = (modelId: string) => modelId && !isLegacyPlaceholderModel(modelId) ? modelId : 'default'
function formatCountdown(target?: number, now = Date.now()) {
  if (!target) return ''
  const remain = Math.max(0, Math.ceil((target - now) / 1000))
  const m = Math.floor(remain / 60)
  const s = remain % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

export function CodexPanel({ task, project, initialModels = [], onModelsLoaded, actionContainer }: { task: Task; project?: Project; initialModels?: CodexModel[]; onModelsLoaded?: (models: CodexModel[]) => void; actionContainer: HTMLDivElement | null }) {
  const formId = useId()
  const [runs, setRuns] = useState<CodexRun[]>([])
  const [selected, setSelected] = useState('')
  const [models, setModels] = useState<CodexModel[]>(initialModels)
  const [model, setModel] = useState(() => initialTaskModel(task.modelId))
  const [reasoningEffort, setReasoningEffort] = useState('')
  const [permission, setPermission] = useState<CodexPermission>('read-only')
  const [approval, setApproval] = useState<CodexApproval>('never')
  const [fullAccess, setFullAccess] = useState(false)
  const [continuing, setContinuing] = useState(false)
  const [message, setMessage] = useState('')
  const [attempt, setAttempt] = useState<CodexStart>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [loaded, setLoaded] = useState(false)
  const [nowTick, setNowTick] = useState(() => Date.now())
  const writing = useRef(false)
  const mounted = useRef(true)
  const generation = useRef(0)
  const endpoint = `/api/tasks/${encodeURIComponent(task.id)}/codex/runs`
  const current = runs.find((run) => run.id === selected) ?? runs[0]
  const hasLive = runs.some(live)
  const canStart = loaded && !hasLive && ['todo', 'in_progress'].includes(task.status) && !!project?.path
  const selectedModel = models.find((entry) => model === 'default' ? entry.isDefault : entry.id === model)
  const supportedEfforts = selectedModel?.supportedReasoningEfforts ?? []
  const selectedEffort = supportedEfforts.some((option) => option.reasoningEffort === reasoningEffort) ? reasoningEffort : ''
  const effectiveEffort = continuing && current ? current.requested.reasoningEffort : selectedEffort

  const reload = async () => {
    const request = ++generation.current
    const value = await serviceRequest(endpoint) as { runs: CodexRun[] }
    if (mounted.current && request === generation.current) { setRuns(value.runs); setLoaded(true) }
    return value.runs
  }
  useEffect(() => {
    if (initialModels.length > 0 && models.length === 0) setModels(initialModels)
  }, [initialModels, models.length])
  useEffect(() => {
    setModel(initialTaskModel(task.modelId))
    setReasoningEffort('')
  }, [task.id, task.modelId])
  useEffect(() => {
    if (reasoningEffort && !selectedEffort) setReasoningEffort('')
  }, [reasoningEffort, selectedEffort])
  useEffect(() => {
    if (!project?.path || models.length > 0) return
    let active = true
    void serviceRequest(`/api/projects/${encodeURIComponent(task.projectId)}/codex/models?taskId=${encodeURIComponent(task.id)}`)
      .then((value) => {
        if (!active) return
        const next = (value as { models: CodexModel[] }).models
        setModels(next)
        onModelsLoaded?.(next)
      })
      .catch(() => { /* 详情页静默跳过，用户仍可点刷新模型查看原因。 */ })
    return () => { active = false }
  }, [project?.path, task.projectId, task.id])
  useEffect(() => {
    mounted.current = true
    const sync = () => { if (!writing.current) void reload().catch((error) => { if (mounted.current) setError(error.message) }) }
    sync()
    const timer = setInterval(sync, 2000)
    return () => { mounted.current = false; generation.current++; clearInterval(timer) }
  }, [endpoint])
  useEffect(() => {
    if (!current?.earliestStartAt || current.status !== 'queued') return
    const timer = setInterval(() => setNowTick(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [current?.earliestStartAt, current?.status])
  const perform = async (action: () => Promise<unknown>) => {
    if (writing.current) return
    writing.current = true; setBusy(true); setError(''); generation.current++
    try { await action(); await reload() }
    catch (error) { if (mounted.current) setError(error instanceof Error ? error.message : 'Codex 操作失败。') }
    finally { writing.current = false; if (mounted.current) setBusy(false) }
  }
  const start = () => perform(async () => {
    const body: CodexStart = attempt ?? {
      operationId: crypto.randomUUID(), expectedVersion: task.version ?? 1,
      model: continuing && current ? current.requested.model : model,
      ...(effectiveEffort ? { reasoningEffort: effectiveEffort } : {}),
      permission: continuing && current ? current.requested.permission : permission,
      approval: continuing && current ? current.requested.approval : approval,
      fullAccessConfirmed: fullAccess,
      ...(continuing && current ? { parentRunId: current.id, message: message.trim() } : {}),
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
  const effectivePermission = continuing && current ? current.requested.permission : permission

  return <section className="detail-section codex-panel" aria-label="Codex 执行">
    <div className="detail-section-heading"><h4><Play size={15} />Codex 执行</h4><button className="text-button" disabled={busy} onClick={() => void perform(async () => {})}><RefreshCw size={13} />刷新</button></div>
    <p className="detail-empty">后台 App Server 创建持久会话，全局最多同时执行 3 个进行中任务（主管与审查会话不占名额）；超出上限或上一任务退出进行中未满 5 分钟时自动在待办排队。默认带出任务选定模型，附件正文暂不自动发送。</p>
    {error && <p className="form-error" role="alert">{error}</p>}
    <form id={formId} onSubmit={(event) => { event.preventDefault(); void start() }}>
      <fieldset disabled={busy || !!attempt || !canStart} className="codex-controls">
        {current?.threadId && !live(current) && <label className="codex-check"><input type="checkbox" checked={continuing} onChange={(event) => { setContinuing(event.target.checked); setFullAccess(false) }} />继续所选会话（沿用模型、思考强度和权限）</label>}
        {!continuing && <div className="form-grid">
          <label className="field">
            <span>实际模型</span>
            <div className="select-wrap">
              <select value={model} onChange={(event) => { setModel(event.target.value); setReasoningEffort('') }}>
                <option value="default">跟随 Codex 默认模型{models.find((entry) => entry.isDefault) ? `（${models.find((entry) => entry.isDefault)!.name}）` : ''}</option>
                {models.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}{entry.isDefault ? '（默认）' : ''}</option>)}
                {model !== 'default' && !models.some((entry) => entry.id === model) && <option value={model}>{model}</option>}
              </select>
              <ChevronDown size={14} />
            </div>
          </label>
          <button type="button" className="button secondary codex-refresh-models" onClick={() => void perform(async () => {
            const value = await serviceRequest(`/api/projects/${encodeURIComponent(task.projectId)}/codex/models?taskId=${encodeURIComponent(task.id)}&refresh=1`) as { models: CodexModel[] }
            if (mounted.current) { setModels(value.models); onModelsLoaded?.(value.models) }
          })}>刷新模型</button>
          <label className="field codex-reasoning">
            <span>思考强度</span>
            <div className="select-wrap">
              <select value={selectedEffort} disabled={supportedEfforts.length === 0} onChange={(event) => setReasoningEffort(event.target.value)}>
                <option value="">跟随 Codex 配置</option>
                {supportedEfforts.map((option) => <option key={option.reasoningEffort} value={option.reasoningEffort} title={option.description}>{reasoningEffortLabel(option.reasoningEffort)}</option>)}
              </select>
              <ChevronDown size={14} />
            </div>
            {supportedEfforts.length === 0 && <small>尚未获取此模型支持的思考强度，请刷新模型。</small>}
          </label>
          <label className="field">
            <span>执行权限</span>
            <div className="select-wrap">
              <select value={permission} onChange={(event) => { setPermission(event.target.value as CodexPermission); setFullAccess(false) }}>
                {Object.entries(CODEX_PERMISSIONS).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
              </select>
              <ChevronDown size={14} />
            </div>
          </label>
          <label className="field">
            <span>审批策略</span>
            <div className="select-wrap">
              <select value={approval} onChange={(event) => setApproval(event.target.value as CodexApproval)}>
                <option value="never">禁止提权，越界操作拒绝</option>
                <option value="on-request">按需向人工申请</option>
              </select>
              <ChevronDown size={14} />
            </div>
          </label>
        </div>}
        {continuing && current && <p className="detail-empty">沿用思考强度：{reasoningEffortLabel(current.requested.reasoningEffort)}</p>}
        <p className="detail-empty">只读与工作区写入均请求禁用网络；工作区写入只授权当前项目。按需审批可能请求扩大访问，请逐项核对。全权限可访问项目外文件和网络。</p>
        {effectivePermission === 'danger-full-access' && <label className="codex-check codex-warning"><input required type="checkbox" checked={fullAccess} onChange={(event) => setFullAccess(event.target.checked)} />我明确允许本次全权限执行，理解其可修改项目外文件并访问网络。</label>}
        {continuing && <label className="field"><span>补充消息</span><textarea required maxLength={10_000} rows={3} value={message} onChange={(event) => setMessage(event.target.value)} placeholder="说明本轮需要继续处理的内容" /></label>}
      </fieldset>
      {actionContainer && createPortal(<button type="submit" form={formId} className="button primary" disabled={busy || (!attempt && (!canStart || effectivePermission === 'danger-full-access' && !fullAccess || continuing && !message.trim()))}><Play size={14} />{attempt ? '重试相同请求' : continuing ? '发送并继续会话' : '启动 Codex 执行'}</button>, actionContainer)}
      {!canStart && !attempt && <p className="detail-empty">{hasLive ? '该任务已有排队、执行中或结果未知的会话，请先取消排队、停止或同步历史。' : '需连接服务、填写真实项目目录，并将任务置于待办或进行中。'}</p>}
    </form>
    {runs.length > 0 && <div className="codex-record">
      <label className="field"><span>执行记录</span><select value={current?.id ?? ''} disabled={busy} onChange={(event) => { setSelected(event.target.value); setContinuing(false); setFullAccess(false) }}>{runs.map((run) => <option key={run.id} value={run.id}>{new Date(run.createdAt).toLocaleString('zh-CN')} · {CODEX_RUN_LABELS[run.status]}</option>)}</select></label>
      {current && <>
        <div className="codex-summary">
          <strong>{CODEX_RUN_LABELS[current.status]}</strong>
          <span>需求版本 v{current.taskVersion}</span>
          {current.status === 'queued' && current.queuePosition && <span className="queue-pill">排队第 {current.queuePosition} 位</span>}
        </div>
        {current.status === 'queued' && (
          <div className="codex-queue-notice">
            <p>{current.queueReason ?? '等待前序任务退出进行中并完成 5 分钟冷却后自动开始。'}</p>
            {current.earliestStartAt && <p>预计冷却倒计时：<strong>{formatCountdown(current.earliestStartAt, nowTick)}</strong></p>}
          </div>
        )}
        <p>请求：{current.requested.model} · 思考强度：{reasoningEffortLabel(current.requested.reasoningEffort)} · {CODEX_PERMISSIONS[current.requested.permission]} · {current.requested.approval}</p>
        <p>服务已确认：{current.effective ? `${current.effective.model} · ${current.effective.sandbox.type} · ${current.effective.approval} · 审批交由 ${current.effective.reviewer}` : '尚未确认，不代表已生效'}</p>
        <code className="codex-path">{current.cwd}</code>
        {current.threadId && <div className="codex-thread"><code>{current.threadId}</code><button className="text-button" onClick={() => void perform(() => navigator.clipboard.writeText(current.threadId!))}>复制会话 ID</button></div>}
        <details><summary>查看需求快照与权限详情</summary><pre>{current.prompt}</pre><p>线程返回权限：</p><pre>{JSON.stringify(current.effective ?? null, null, 2)}</pre><p>本轮显式请求权限（非操作系统隔离实测）：</p><pre>{JSON.stringify(current.turnPolicy ?? null, null, 2)}</pre></details>
        {current.error && <p className="form-error">{current.error}</p>}
        <div className="workflow-actions">
          {current.status === 'queued' && <button className="button secondary" disabled={busy} onClick={() => void action('stop')}><Square size={13} />取消排队</button>}
          {['running', 'waiting_approval'].includes(current.status) && <button className="button secondary" disabled={busy || !current.turnId} onClick={() => void action('stop')}><Square size={13} />停止本轮</button>}
          {current.threadId && ['disconnected', 'failed', 'interrupted', 'completed'].includes(current.status) && <button className="button secondary" disabled={busy} onClick={() => void action('refresh')}><RefreshCw size={13} />同步会话历史</button>}
        </div>
        {current.pendingApprovals.map((entry) => <div key={entry.id} className="codex-warning"><strong>等待人工审批 · {entry.method}</strong><pre>{entry.details}</pre><p>允许仅作用于本次请求，可能扩大当前访问范围。</p><div className="workflow-actions"><button className="button secondary" disabled={busy} onClick={() => void action('approval', { approvalId: entry.id, approved: false })}>拒绝</button><button className="button danger" disabled={busy} onClick={() => void action('approval', { approvalId: entry.id, approved: true })}>允许本次</button></div></div>)}
        <div className="codex-output" aria-label="Codex 回复"><pre>{current.output || '尚无回复。执行完成不等于任务已通过审查或验收。'}</pre>{current.truncated && <p className="detail-empty">网页输出已截断，请到桌面版查看完整历史。</p>}</div>
        <details><summary>执行事件（最多 100 条）</summary><ol className="codex-events">{current.events.map((event, index) => <li key={index}><time>{new Date(event.time).toLocaleTimeString('zh-CN')}</time><pre>{event.text}</pre></li>)}</ol></details>
      </>}
    </div>}
  </section>
}
