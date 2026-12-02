import { useState } from 'react'
import type { BoardData, Task } from '../data'
import { coordinationContext, validCoordination, type TaskCoordination } from '../task-coordination'

export function TaskCoordinationPanel({ task, board, disabled, onSave, onOpenTask }: {
  task: Task
  board: Pick<BoardData, 'tasks' | 'trashedTasks'>
  disabled?: boolean
  onSave: (coordination: TaskCoordination, expectedVersion: number) => Promise<boolean>
  onOpenTask?: (id: string) => void
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState<TaskCoordination>({})
  const [version, setVersion] = useState(task.version ?? 1)
  const [busy, setBusy] = useState(false)
  const context = coordinationContext(task, board)
  const reload = () => { setDraft(structuredClone(task.coordination ?? {})); setVersion(task.version ?? 1); setEditing(true) }
  const stale = editing && version !== (task.version ?? 1)
  const set = <K extends keyof TaskCoordination>(key: K, value: TaskCoordination[K]) => setDraft((current) => ({ ...current, [key]: value }))
  const save = async () => {
    if (busy || disabled || stale || !validCoordination(draft)) return
    setBusy(true)
    try { if (await onSave(draft, version)) setEditing(false) }
    finally { setBusy(false) }
  }
  const candidates = board.tasks.filter((t) => t.projectId === task.projectId && t.id !== task.id)
  return <section className="detail-card coordination-panel" aria-label="任务交接与共享决定">
    <div className="detail-card-header">
      <div className="detail-card-title"><h4>任务交接与共享决定</h4></div>
      {!editing && <button type="button" className="text-button" disabled={disabled} onClick={reload}>管理交接</button>}
    </div>
    <p className="muted">同组任务及前置链共用已确认决定。步骤阻塞只限制对应工作；交接就绪不代表最终验收或启动授权。</p>
    {context.startBlockers.length > 0 && <div role="status" className="coordination-warning">启动待满足：{context.startBlockers.join('；')}</div>}
    {context.warnings.map((warning) => <p key={warning} className="coordination-warning">{warning}</p>)}
    {!editing ? <>
      {task.coordination?.group && <p>任务组：{task.coordination.group}</p>}
      {context.dependencies.map((d) => <p key={d.taskId}>{d.satisfied ? '✓ ' : '等待 '}{d.reason}{d.handoff && <small> · {d.handoff}</small>}</p>)}
      {task.coordination?.handoff && <p>本卡交接：{task.coordination.handoff.ready ? '已就绪' : '尚未就绪'} · {task.coordination.handoff.summary}</p>}
      {context.decisions.map((d) => <div key={`${d.sourceTaskId}/${d.id}`} className="coordination-entry">
        <strong>{d.topic} · {d.status === 'confirmed' ? '已确认' : '已撤销'}</strong>
        <p>{d.conclusion}</p>
        <button type="button" className="text-button" disabled={!onOpenTask || d.sourceTaskId === task.id} onClick={() => onOpenTask?.(d.sourceTaskId)}>来源：{d.sourceTaskId}（在来源卡修改或撤销）</button>
      </div>)}
      {context.blockers.map((b) => <p key={b.id}><strong>{b.status === 'resolved' ? '已解除' : b.scope === 'step' ? '仅步骤阻塞' : '整卡阻塞'}：{b.affectedWork}</strong><br />{b.reason}<br />负责人：{b.owner}；解除条件：{b.resolution}</p>)}
      {!task.coordination && context.decisions.length === 0 && <p className="muted">尚未设置。可按需登记，无需为每张卡填写。</p>}
    </> : <fieldset disabled={disabled || busy} className="coordination-editor">
      {stale && <p role="alert">任务已更新，草稿仍保留。请复制需要的内容后重新载入，避免覆盖新的确认。</p>}
      <label>任务组名称<input aria-label="任务组名称" maxLength={80} value={draft.group ?? ''} onChange={(e) => set('group', e.target.value)} placeholder="同项目的相关任务使用相同名称" /></label>
      <h5>前置交接</h5>
      {(draft.dependencies ?? []).map((dep, index) => <div className="coordination-entry" key={index}>
        <label>前置任务<select aria-label={`前置任务 ${index + 1}`} value={dep.taskId} onChange={(e) => set('dependencies', draft.dependencies!.map((d, i) => i === index ? { ...d, taskId: e.target.value } : d))}>
          <option value="">请选择任务</option>
          {!candidates.some((t) => t.id === dep.taskId) && dep.taskId && <option value={dep.taskId}>{dep.taskId}（不可用）</option>}
          {candidates.map((t) => <option key={t.id} value={t.id}>{t.id} · {t.title}</option>)}
        </select></label>
        <label>就绪条件<select value={dep.readyWhen} onChange={(e) => set('dependencies', draft.dependencies!.map((d, i) => i === index ? { ...d, readyWhen: e.target.value as 'handoff' | 'done' } : d))}>
          <option value="handoff">前置确认交接即可</option><option value="done">须人工验收完成</option>
        </select></label>
        <label>需要前置提供什么<input maxLength={500} value={dep.requirement} onChange={(e) => set('dependencies', draft.dependencies!.map((d, i) => i === index ? { ...d, requirement: e.target.value } : d))} /></label>
        <button type="button" className="text-button" onClick={() => set('dependencies', draft.dependencies!.filter((_, i) => i !== index))}>移除此依赖</button>
      </div>)}
      <button type="button" className="text-button" disabled={(draft.dependencies?.length ?? 0) >= 12} onClick={() => set('dependencies', [...(draft.dependencies ?? []), { taskId: '', readyWhen: 'handoff', requirement: '' }])}>添加前置任务</button>
      <label>本卡交接内容<textarea maxLength={2000} value={draft.handoff?.summary ?? ''} onChange={(e) => set('handoff', { ready: draft.handoff?.ready ?? false, summary: e.target.value })} placeholder="接口位置、已交付内容、适用范围与剩余限制" /></label>
      <label className="coordination-checkbox"><input type="checkbox" checked={draft.handoff?.ready ?? false} onChange={(e) => set('handoff', { summary: draft.handoff?.summary ?? '', ready: e.target.checked })} />确认上述内容可交接（不代表整卡验收）</label>
      <h5>本卡维护的共享决定</h5>
      <p className="muted">修改同一条决定可替代旧结论，撤销后下游不再沿用；历史保存在任务动态中。</p>
      {(draft.decisions ?? []).map((d, index) => <div className="coordination-entry" key={d.id}>
        <label>决定主题<input maxLength={200} value={d.topic} onChange={(e) => set('decisions', draft.decisions!.map((v, i) => i === index ? { ...v, topic: e.target.value } : v))} /></label>
        <label>人工确认结论<textarea maxLength={2000} value={d.conclusion} onChange={(e) => set('decisions', draft.decisions!.map((v, i) => i === index ? { ...v, conclusion: e.target.value } : v))} /></label>
        <label>决定状态<select value={d.status} onChange={(e) => set('decisions', draft.decisions!.map((v, i) => i === index ? { ...v, status: e.target.value as 'confirmed' | 'withdrawn' } : v))}><option value="confirmed">已人工确认</option><option value="withdrawn">已撤销</option></select></label>
        {!task.coordination?.decisions?.some((old) => old.id === d.id) && <button type="button" className="text-button" onClick={() => set('decisions', draft.decisions!.filter((_, i) => i !== index))}>移除未保存决定</button>}
      </div>)}
      <button type="button" className="text-button" disabled={(draft.decisions?.length ?? 0) >= 20} onClick={() => set('decisions', [...(draft.decisions ?? []), { id: crypto.randomUUID(), topic: '', conclusion: '', status: 'confirmed' }])}>添加已确认决定</button>
      <h5>阻塞范围</h5>
      {(draft.blockers ?? []).map((b, index) => {
        const update = (patch: Partial<typeof b>) => set('blockers', draft.blockers!.map((v, i) => i === index ? { ...v, ...patch } : v))
        return <div className="coordination-entry" key={b.id}>
          <label>影响范围<select value={b.scope} onChange={(e) => update({ scope: e.target.value as 'task' | 'step' })}><option value="step">仅影响具体步骤</option><option value="task">阻塞整卡启动</option></select></label>
          <label>阻塞类型<select value={b.kind} onChange={(e) => update({ kind: e.target.value as typeof b.kind })}><option value="decision">待业务决定</option><option value="dependency">待前置交付</option><option value="code">代码问题</option><option value="evidence">证据缺口</option></select></label>
          <label>受影响的工作<input maxLength={500} value={b.affectedWork} onChange={(e) => update({ affectedWork: e.target.value })} /></label>
          <label>原因与依据<textarea maxLength={1000} value={b.reason} onChange={(e) => update({ reason: e.target.value })} /></label>
          <label>由谁解除<input maxLength={200} value={b.owner} onChange={(e) => update({ owner: e.target.value })} /></label>
          <label>解除条件<input maxLength={1000} value={b.resolution} onChange={(e) => update({ resolution: e.target.value })} /></label>
          <label>阻塞状态<select value={b.status} onChange={(e) => update({ status: e.target.value as 'open' | 'resolved' })}><option value="open">待解除</option><option value="resolved">已解除</option></select></label>
          {!task.coordination?.blockers?.some((old) => old.id === b.id) && <button type="button" className="text-button" onClick={() => set('blockers', draft.blockers!.filter((_, i) => i !== index))}>移除未保存阻塞</button>}
        </div>
      })}
      <button type="button" className="text-button" disabled={(draft.blockers?.length ?? 0) >= 20} onClick={() => set('blockers', [...(draft.blockers ?? []), { id: crypto.randomUUID(), kind: 'decision', scope: 'step', affectedWork: '', reason: '', owner: '', resolution: '', status: 'open' }])}>添加阻塞说明</button>
      <div className="coordination-actions">
        <button type="button" className="button primary" disabled={stale || !validCoordination(draft)} onClick={() => void save()}>保存交接信息</button>
        <button type="button" className="button secondary" onClick={() => setEditing(false)}>取消</button>
        {stale && <button type="button" className="text-button" onClick={reload}>重新载入（放弃当前草稿）</button>}
      </div>
    </fieldset>}
  </section>
}
