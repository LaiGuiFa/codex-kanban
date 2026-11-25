import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, Bot, CheckCircle2, FileSearch, Loader2, RefreshCw, ShieldAlert } from 'lucide-react'
import { serviceRequest } from './api'
import type { Project, Task } from './data'
import type { CodeReviewRun, ReviewSeverity } from './supervisor-types'

const SEVERITY_LABELS: Record<ReviewSeverity, string> = {
  blocker: '阻塞',
  major: '严重',
  minor: '一般',
  suggestion: '建议',
}

export function ReviewPanel({
  task,
  project,
  reworkCount,
  maxReworkCycles,
  onOpenSupervisor,
  onRefreshSupervisor,
}: {
  task: Task
  project?: Project
  reworkCount: number
  maxReworkCycles: number
  onOpenSupervisor: (taskId: string) => void
  onRefreshSupervisor: () => Promise<void>
}) {
  const [reviews, setReviews] = useState<CodeReviewRun[]>([])
  const [selectedId, setSelectedId] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const mounted = useRef(true)

  const endpoint = `/api/tasks/${encodeURIComponent(task.id)}/reviews`
  const current = reviews.find((entry) => entry.id === selectedId) ?? reviews[0]
  const running = reviews.some((entry) => entry.status === 'running')
  const canReview = !!project?.path && task.status !== 'done' && !running

  const reload = async () => {
    const value = await serviceRequest(endpoint) as { reviews: CodeReviewRun[] }
    if (mounted.current) setReviews(value.reviews)
    return value.reviews
  }

  useEffect(() => {
    mounted.current = true
    void reload().catch((err) => { if (mounted.current) setError(err instanceof Error ? err.message : '读取审查记录失败。') })
    const timer = setInterval(() => {
      void reload().catch(() => {})
    }, running ? 2000 : 5000)
    return () => { mounted.current = false; clearInterval(timer) }
  }, [endpoint, running])

  const startReview = async () => {
    if (busy || !canReview) return
    setBusy(true)
    setError('')
    try {
      const value = await serviceRequest(endpoint, 'POST', {}) as { review: CodeReviewRun }
      if (mounted.current) setSelectedId(value.review.id)
      await reload()
      void onRefreshSupervisor()
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : '启动代码审查失败。')
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  return (
    <section className="detail-section review-panel" aria-label="代码审查 Agent">
      <div className="detail-section-heading">
        <h4><FileSearch size={15} />专职代码审查 Agent（只读）</h4>
        <div className="review-heading-actions">
          <button type="button" className="text-button" onClick={() => onOpenSupervisor(task.id)}>
            <Bot size={13} />交给主管讨论
          </button>
          <button type="button" className="text-button" disabled={busy} onClick={() => void reload()}>
            <RefreshCw size={13} />刷新
          </button>
        </div>
      </div>

      <p className="detail-empty">
        审查 Agent 只做只读代码审查与问题定位（不占 3 个进行中执行名额），不修改文件也不移动卡片；审查结束后自动唤醒全局主管，由主管决定退回待办排队（转述返工清单并提醒你）或推入待验收。
      </p>

      {reworkCount > 0 && (
        <div className={`review-rework-banner ${reworkCount >= maxReworkCycles ? 'is-limit' : ''}`}>
          <AlertTriangle size={14} />
          <span>
            {reworkCount >= maxReworkCycles
              ? `该任务已连续退回返工 ${reworkCount} 次（达到阈值 ${maxReworkCycles}），建议人工核查方案后再决定是否继续排队执行。`
              : `该任务已被主管退回待办返工 ${reworkCount} 次，请在上方执行面板确认修改说明后手动启动或加入排队。`}
          </span>
        </div>
      )}

      {error && <p className="form-error" role="alert">{error}</p>}

      <div className="workflow-actions">
        <button
          type="button"
          className="button secondary"
          disabled={busy || !canReview}
          onClick={() => void startReview()}
        >
          {running ? <><Loader2 size={14} className="spin-icon" />正在只读审查…</> : <><FileSearch size={14} />启动只读代码审查</>}
        </button>
        {!project?.path && <span className="detail-empty">请先为所属项目设置真实目录。</span>}
      </div>

      {reviews.length > 0 && (
        <div className="review-record">
          {reviews.length > 1 && (
            <label className="field">
              <span>历史审查记录</span>
              <select value={current?.id ?? ''} onChange={(e) => setSelectedId(e.target.value)}>
                {reviews.map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {new Date(entry.createdAt).toLocaleString('zh-CN')} · {entry.status === 'running' ? '审查中' : entry.status === 'failed' ? '审查失败' : entry.report?.verdict === 'pass' ? '审查通过' : '需修改'}
                  </option>
                ))}
              </select>
            </label>
          )}

          {current && (
            <div className="review-card">
              <div className="review-card-header">
                <span className={`review-verdict verdict-${current.status === 'completed' ? (current.report?.verdict ?? 'changes_requested') : current.status}`}>
                  {current.status === 'running' ? (
                    <><Loader2 size={13} className="spin-icon" />只读审查执行中…</>
                  ) : current.status === 'failed' ? (
                    <><ShieldAlert size={13} />审查失败</>
                  ) : current.report?.verdict === 'pass' ? (
                    <><CheckCircle2 size={13} />审查通过</>
                  ) : (
                    <><ShieldAlert size={13} />发现问题，需修改</>
                  )}
                </span>
                <span className="review-meta">
                  {current.effectiveModel ?? current.model} · {new Date(current.createdAt).toLocaleString('zh-CN')}
                </span>
              </div>

              {current.error && <p className="form-error">{current.error}</p>}
              {current.report && (
                <>
                  <p className="review-summary">{current.report.summary}</p>
                  {current.report.findings.length > 0 && (
                    <ul className="review-findings">
                      {current.report.findings.map((finding, idx) => (
                        <li key={idx} className={`finding-item severity-${finding.severity}`}>
                          <div className="finding-top">
                            <span className={`severity-tag severity-${finding.severity}`}>{SEVERITY_LABELS[finding.severity]}</span>
                            {(finding.file || finding.line) && (
                              <code>{[finding.file, finding.line].filter(Boolean).join(':')}</code>
                            )}
                          </div>
                          <p className="finding-issue">{finding.issue}</p>
                          <p className="finding-suggestion">建议：{finding.suggestion}</p>
                        </li>
                      ))}
                    </ul>
                  )}
                  {current.report.verificationNotes && (
                    <p className="review-notes">验证覆盖观察：{current.report.verificationNotes}</p>
                  )}
                </>
              )}
              {current.output && (
                <details className="review-raw">
                  <summary>查看审查 Agent 原始输出</summary>
                  <pre>{current.output}</pre>
                </details>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  )
}
