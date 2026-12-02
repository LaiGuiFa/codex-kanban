import { useEffect, useRef, useState } from 'react'
import { serviceRequest } from '../api'
import type { ContentEvidence, EvidenceCheck } from '../evidence-types'

export function EvidenceStatus({ taskId, evidence, observed, label = '报告提交时的内容观察', onCheck }: { taskId: string; evidence?: ContentEvidence; observed?: EvidenceCheck; label?: string; onCheck?: (check: EvidenceCheck) => void }) {
  const [check, setCheck] = useState<EvidenceCheck>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const generation = useRef(0)
  useEffect(() => {
    generation.current++; setCheck(undefined); setBusy(false); setError('')
    const invalidate = () => { generation.current++; setCheck(undefined); setBusy(false) }
    window.addEventListener('focus', invalidate)
    return () => { generation.current++; window.removeEventListener('focus', invalidate) }
  }, [taskId, evidence?.id])
  if (!evidence) return <p className="field-caption">{observed?.reason ?? '未绑定内容快照，对当前代码的适用性未知。'}</p>
  const result = check ?? observed
  return <div className="evidence-status" aria-label="内容版本依据">
    <p>{label}：<code>{evidence.version.slice(0, 12)}</code> · {new Date(evidence.capturedAt).toLocaleString('zh-CN')} · {evidence.files} 个文本文件{evidence.partial && ' · 存在未采集内容'}</p>
    <p role="status">{result ? `${new Date(result.checkedAt).toLocaleString('zh-CN')} 核对：${result.reason}` : '当前适用性待核对；关联快照不证明报告中的命令曾在此版本执行。'}</p>
    <button type="button" className="text-button" disabled={busy} onClick={async () => {
      const request = ++generation.current
      setBusy(true); setError('')
      try {
        const value = await serviceRequest(`/api/tasks/${encodeURIComponent(taskId)}/evidence/check?id=${encodeURIComponent(evidence.id)}`) as EvidenceCheck
        if (request === generation.current) { setCheck(value); onCheck?.(value) }
      } catch (err) { if (request === generation.current) {
        const reason = err instanceof Error ? err.message : '版本核对失败，适用性未知。'
        setError(reason)
        const value: EvidenceCheck = { state: 'unavailable', checkedAt: Date.now(), reason }
        setCheck(value); onCheck?.(value)
      } }
      finally { if (request === generation.current) setBusy(false) }
    }}>{busy ? '正在核对内容…' : '核对当前内容版本'}</button>
    {error && <p className="form-error" role="alert">{error}</p>}
  </div>
}
