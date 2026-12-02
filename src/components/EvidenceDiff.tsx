import { useEffect, useRef, useState } from 'react'
import { BoardRequestError, serviceRequest } from '../api'
import type { EvidenceComparison, TaskEvidenceSummary } from '../evidence-types'
import type { GitPatch } from '../git-types'
import { parseUnifiedDiff } from '../diff-feedback'

const labels = { added: '新增', modified: '修改', deleted: '删除', unavailable: '不可判断' }
export function EvidenceDiff({ taskId, taskVersion, projectPath, view }: { taskId: string; taskVersion?: number; projectPath: string; view: 'initial' | 'round' }) {
  const [summary, setSummary] = useState<TaskEvidenceSummary>()
  const [runId, setRunId] = useState('')
  const [comparison, setComparison] = useState<EvidenceComparison>()
  const [path, setPath] = useState('')
  const [patch, setPatch] = useState<GitPatch>()
  const [error, setError] = useState('')
  const [patchError, setPatchError] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [busy, setBusy] = useState(false)
  const [clearing, setClearing] = useState(false)
  const generation = useRef(0)
  const clearGeneration = useRef(0)
  const clearAttempt = useRef<{ expectedVersion: number; expectedRevision: string; operationId: string; confirmed: true } | undefined>(undefined)
  const endpoint = `/api/tasks/${encodeURIComponent(taskId)}/evidence`
  const selected = summary?.rounds.find((round) => round.runId === runId) ?? summary?.rounds[0]
  const query = `view=${view}${view === 'round' && selected ? `&runId=${encodeURIComponent(selected.runId)}` : ''}`
  useEffect(() => {
    let active = true
    setSummary(undefined); setError('')
    serviceRequest(endpoint).then((value: TaskEvidenceSummary) => {
      if (!active) return
      if (!Array.isArray(value.rounds)) throw new Error('服务未提供轮次快照，请确认服务已更新。')
      setSummary(value)
    }).catch((err) => { if (active) setError(err instanceof Error ? err.message : '快照读取失败。') })
    return () => { active = false }
  }, [endpoint, projectPath, refresh])
  useEffect(() => {
    let active = true
    generation.current++; setComparison(undefined); setPath(''); setPatch(undefined); setPatchError('')
    if (!summary || view === 'round' && !selected) { setBusy(false); return }
    setBusy(true); setError('')
    serviceRequest(`${endpoint}/compare?${query}`).then((value: EvidenceComparison) => { if (active) setComparison(value) })
      .catch((err) => { if (active) setError(err instanceof Error ? err.message : '历史差异读取失败。') })
      .finally(() => { if (active) setBusy(false) })
    return () => { active = false; generation.current++ }
  }, [endpoint, projectPath, summary, query, view, selected])
  useEffect(() => { clearAttempt.current = undefined; setClearing(false); return () => { generation.current++; clearGeneration.current++ } }, [taskId, projectPath])
  const selectFile = async (next: string) => {
    if (!comparison) return
    const request = ++generation.current
    setPath(next); setPatch(undefined); setPatchError('')
    try {
      const value = await serviceRequest(`${endpoint}/compare?${query}&version=${comparison.version}&path=${encodeURIComponent(next)}`) as GitPatch
      if (request === generation.current) setPatch(value)
    } catch (err) { if (request === generation.current) setPatchError(err instanceof Error ? err.message : '历史补丁读取失败。') }
  }
  return <section aria-label="历史内容差异">
    <div className="git-heading"><p>{view === 'round' ? '所选轮次开始→结束' : '任务初始→当前工作区'} · 文件内容比较，不表示作者归属或暂存状态</p><button type="button" className="button secondary" disabled={busy || clearing} onClick={() => setRefresh((value) => value + 1)}>刷新历史差异</button></div>
    {view === 'round' && summary && <label className="field"><span>选择执行轮次</span><select aria-label="选择执行轮次" value={selected?.runId ?? ''} onChange={(event) => setRunId(event.target.value)}>{summary.rounds.map((round) => <option key={round.runId} value={round.runId}>{new Date(round.startedAt).toLocaleString('zh-CN')} · {round.runId.slice(0, 8)} · {round.end ? round.outcome ?? '已记录结束' : '缺少可靠结束快照'}</option>)}</select></label>}
    {summary?.initialUnavailable && <p className="field-caption">{summary.initialUnavailable}</p>}
    {view === 'round' && selected?.unavailable && <p className="field-caption">{selected.unavailable}</p>}
    {view === 'round' && summary && !selected && <p className="detail-empty">没有已保存的执行轮次；旧会话不会补造历史快照。</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
    {busy && <p role="status">正在核对历史内容…</p>}
    {comparison && <>
      <p className="field-caption">{new Date(comparison.before.capturedAt).toLocaleString('zh-CN')}（{comparison.beforeBranch}@{comparison.beforeHead?.slice(0, 8) ?? '无提交'}）→ {new Date(comparison.after.capturedAt).toLocaleString('zh-CN')}（{comparison.afterBranch}@{comparison.afterHead?.slice(0, 8) ?? '无提交'}）。历史视图只读；添加行内意见请返回当前工作区。</p>
      {!!comparison.limitations.length && <details><summary>未覆盖项与比较限制（{comparison.limitations.length}）</summary><ul>{comparison.limitations.map((item, index) => <li key={index}>{item}</li>)}</ul></details>}
      <div className="git-summary">{comparison.files.filter((file) => file.change !== 'unavailable').length} 个变化文件 · {comparison.files.filter((file) => file.change === 'unavailable').length} 个不可判断项</div>
      <div className="git-layout"><nav className="git-files" aria-label="历史变更文件">{comparison.files.length ? comparison.files.map((file) => <button type="button" key={file.path} disabled={file.change === 'unavailable'} aria-pressed={path === file.path} className={path === file.path ? 'selected' : ''} onClick={() => void selectFile(file.path)}><span className="git-file-name">{file.path}</span><small>{labels[file.change]}</small></button>) : <p className="detail-empty">采集范围内没有内容变化。</p>}</nav>
        <section className="git-patch" aria-label="历史文件差异"><div className="git-patch-title">{path || '选择文件查看历史内容差异'}</div>{patchError ? <p className="form-error" role="alert">{patchError}</p> : patch ? <>
          {patch.truncated && <p className="form-error">补丁已截断（128 KiB / 2000 行），不能据此判断完整变更。</p>}
          <div className="git-numbered-patch" tabIndex={0} aria-label="历史差异内容">{parseUnifiedDiff(patch.text).map((line, index) => <div key={index} className={`diff-line diff-${line.kind}`}><span className="diff-line-number">{line.oldLine ?? ''}</span><span className="diff-line-number">{line.newLine ?? ''}</span><code>{line.text || ' '}</code></div>)}</div>
        </> : path ? <p role="status">正在读取历史补丁…</p> : <p className="detail-empty">历史补丁不会修改工作文件或 Git。</p>}</section></div>
    </>}
    {summary && <details className="evidence-policy"><summary>采集、保存与清理范围</summary><p>{summary.policy}</p><p>清理会删除本任务的初始、轮次和报告观察快照，使相应内容版本不可再核对；保留任务、会话、报告正文、项目文件与 Git。初始基线清理后不重新建立。</p><button type="button" className="button danger" disabled={clearing || !taskVersion} onClick={async () => {
      if (!taskVersion) return
      if (!clearAttempt.current) {
        if (!window.confirm('确认清理本任务全部内容快照？初始基线也会删除且不重建，历史报告将无法核对；任务、会话、项目文件和 Git 保留。')) return
        clearAttempt.current = { expectedVersion: taskVersion, expectedRevision: summary.revision, operationId: crypto.randomUUID(), confirmed: true }
      }
      const request = ++clearGeneration.current
      setClearing(true); setError('')
      try {
        await serviceRequest(`${endpoint}/clear`, 'POST', clearAttempt.current)
        if (request === clearGeneration.current) { clearAttempt.current = undefined; setRefresh((value) => value + 1) }
      } catch (err) { if (request === clearGeneration.current) {
        if (err instanceof BoardRequestError && err.status < 500) clearAttempt.current = undefined
        setError(err instanceof Error ? err.message : '清理结果未知，请重试同一请求。')
      } }
      finally { if (request === clearGeneration.current) setClearing(false) }
    }}>{clearing ? '正在清理快照…' : clearAttempt.current ? '重试同一清理请求' : '清理本任务内容快照'}</button></details>}
  </section>
}
