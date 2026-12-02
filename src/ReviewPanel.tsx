import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, Bot, CheckCircle2, ChevronDown, FileSearch, Loader2, RefreshCw, ShieldAlert } from 'lucide-react'
import { serviceRequest } from './api'
import { usePageVisible } from './hooks/usePageVisible'
import { isSseLive, onServerEvent } from './sse'
import type { Project, Task } from './data'
import type { CodeReviewRun, ReviewSeverity } from './supervisor-types'
import { REVIEW_PRIORITY } from './supervisor-types'
import { EvidenceStatus } from './components/EvidenceStatus'
import type { EvidenceCheck } from './evidence-types'

export interface ReviewStatusSummary {
  count: number
  running: boolean
  latestVerdict?: 'pass' | 'changes_requested' | 'needs_evidence' | 'failed'
}

function needsVersionCheck(review: CodeReviewRun) { return (!!review.contentEvidence || !!review.evidenceCheck) && review.evidenceCheck?.state !== 'matching' }

export function summarizeReviews(reviews: CodeReviewRun[]): ReviewStatusSummary {
  const latest = reviews[0]
  const latestVerdict = !latest ? undefined : latest.status === 'failed' ? 'failed' : latest.status === 'completed' ? (needsVersionCheck(latest) ? 'needs_evidence' : latest.report?.verdict ?? 'changes_requested') : undefined
  return { count: reviews.length, running: reviews.some((entry) => entry.status === 'running'), latestVerdict }
}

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
  onStatusSummary,
  active = true,
}: {
  active?: boolean
  task: Task
  project?: Project
  reworkCount: number
  maxReworkCycles: number
  onOpenSupervisor: (taskId: string) => void
  onRefreshSupervisor: () => Promise<void>
  onStatusSummary?: (summary: ReviewStatusSummary) => void
}) {
  const pageVisible = usePageVisible()
  const [reviews, setReviews] = useState<CodeReviewRun[]>([])
  const [selectedId, setSelectedId] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [sseLive, setSseLive] = useState(() => isSseLive())
  const mounted = useRef(true)
  const localChecks = useRef(new Map<string, EvidenceCheck>())

  const endpoint = `/api/tasks/${encodeURIComponent(task.id)}/reviews`
  const current = reviews.find((entry) => entry.id === selectedId) ?? reviews[0]
  const running = reviews.some((entry) => entry.status === 'running')
  const queued = reviews.some((entry) => entry.status === 'queued')
  const canReview = !!project?.path && task.status !== 'done' && !running && !queued

  const reload = async () => {
    const value = await serviceRequest(endpoint) as { reviews: CodeReviewRun[] }
    if (mounted.current) setReviews(value.reviews.map((entry) => {
      const check = entry.contentEvidence && localChecks.current.get(entry.contentEvidence.id)
      return check && check.checkedAt >= (entry.evidenceCheck?.checkedAt ?? 0) ? { ...entry, evidenceCheck: check } : entry
    }))
    return value.reviews
  }

  useEffect(() => {
    onStatusSummary?.(summarizeReviews(reviews))
  }, [reviews, running, onStatusSummary])

  useEffect(() => onServerEvent('status', ({ live }) => setSseLive(live)), [])

  useEffect(() => {
    mounted.current = true
    const sync = () => { if (pageVisible) void reload().catch((err) => { if (mounted.current) setError(err instanceof Error ? err.message : '读取审查记录失败。') }) }
    sync()
    const unsubscribe = onServerEvent('supervisor', (event) => {
      if (!event.reviewTaskId || event.reviewTaskId === task.id) sync()
    })
    const timer = active && pageVisible ? setInterval(sync, sseLive ? 15_000 : (running || queued ? 2_500 : 5_000)) : undefined
    return () => { mounted.current = false; unsubscribe(); clearInterval(timer) }
  }, [endpoint, running, queued, task.id, sseLive, active, pageVisible])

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
    <section className="review-workspace" aria-label="代码审查 Agent">
      {reworkCount > 0 && (
        <div className={`review-rework-banner ${reworkCount >= maxReworkCycles ? 'is-limit' : ''}`}>
          <AlertTriangle size={15} />
          <span>
            {reworkCount >= maxReworkCycles
              ? `该任务已连续退回返工 ${reworkCount} 次（达到阈值 ${maxReworkCycles}），建议人工核查方案后再决定是否继续排队执行。`
              : `该任务已被主管退回待办返工 ${reworkCount} 次，请确认修改说明后在「Codex 执行」页启动或排队。`}
          </span>
        </div>
      )}

      {error && <p className="form-error codex-error-banner" role="alert">{error}</p>}

      <div className="detail-card review-action-card">
        <div className="detail-card-header">
          <div className="detail-card-title">
            <FileSearch size={15} />
            <h4>只读代码审查</h4>
          </div>
          <div className="detail-card-tools">
            <button type="button" className="text-button inline-tool-btn" onClick={() => onOpenSupervisor(task.id)}>
              <Bot size={12} />交给主管讨论
            </button>
            <button type="button" className="text-button inline-tool-btn" disabled={busy} onClick={() => void reload()}>
              <RefreshCw size={12} />刷新
            </button>
          </div>
        </div>

        <div className="review-launch-row">
          <p className="review-launch-desc">
            {!project?.path
              ? '请先为所属项目设置真实目录，再启动只读代码审查。'
              : '全局仅 1 个审查 Agent，按送审顺序排队，每轮结束后间隔 3 分钟。仅静态只读审查，不运行项目或测试（不占 3 个进行中名额）；报告保存到 review_log，结束后由主管决定退回待办或推入待验收。'}
          </p>
          <button
            type="button"
            className="button primary"
            disabled={busy || !canReview}
            onClick={() => void startReview()}
          >
            {queued ? '排队等待审查' : running ? <><Loader2 size={14} className="spin-icon" />正在只读审查…</> : <><FileSearch size={14} />启动代码审查</>}
          </button>
        </div>
      </div>

      {reviews.length > 0 && current ? (
        <div className="detail-card review-report-card">
          {reviews.length > 1 && (
            <div className="review-history-bar">
              <span>审查记录（{reviews.length}）</span>
              <div className="select-wrap">
                <select aria-label="选择历史审查记录" value={current.id} onChange={(e) => setSelectedId(e.target.value)}>
                  {reviews.map((entry) => (
                    <option key={entry.id} value={entry.id}>
                      {new Date(entry.createdAt).toLocaleString('zh-CN')} · {entry.status === 'queued' ? '排队中' : entry.status === 'running' ? '审查中' : entry.status === 'failed' ? '审查失败' : needsVersionCheck(entry) ? '内容版本待核对' : entry.report?.verdict === 'pass' ? '审查通过' : entry.report?.verdict === 'needs_evidence' ? '待补充依据' : '需修改'}
                    </option>
                  ))}
                </select>
                <ChevronDown size={13} />
              </div>
            </div>
          )}

          <div className="review-card">
            <div className="review-card-header">
              <span className={`review-verdict verdict-${current.status === 'completed' ? (needsVersionCheck(current) ? 'needs_evidence' : current.report?.verdict ?? 'changes_requested') : current.status}`}>
                {current.status === 'queued' ? (
                  <><FileSearch size={13} />排队中，等待审查名额及 3 分钟间隔</>
                ) : current.status === 'running' ? (
                  <><Loader2 size={13} className="spin-icon" />只读审查执行中…</>
                ) : current.status === 'failed' ? (
                  <><ShieldAlert size={13} />审查失败</>
                ) : needsVersionCheck(current) ? (
                  <><FileSearch size={13} />内容版本待核对{current.report?.verdict === 'pass' ? '，原报告称通过' : ''}</>
                ) : current.report?.verdict === 'needs_evidence' ? (
                  <><FileSearch size={13} />待补充依据，保留审查</>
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
            <EvidenceStatus key={current.id} taskId={task.id} evidence={current.contentEvidence} observed={current.evidenceCheck} label="审查开始时的内容观察" onCheck={(check) => {
              if (current.contentEvidence) localChecks.current.set(current.contentEvidence.id, check)
              setReviews((entries) => entries.map((entry) => entry.id === current.id ? { ...entry, evidenceCheck: check } : entry))
            }} />
            {current.report && (
              <>
                <p className="review-summary">{current.report.summary}</p>
                {current.report.verdict === 'needs_evidence' && <p className="review-notes">尚不能判定审查通过，也没有据此要求代码返工；请补充以下具体依据后重新审查。</p>}
                {!!current.report.evidenceRequests?.length && <ul className="review-notes">{current.report.evidenceRequests.map((request, index) => <li key={index}>{request}</li>)}</ul>}
                {current.report.findings.length > 0 && (
                  <ul className="review-findings">
                    {current.report.findings.map((finding, idx) => (
                      <li key={idx} className={`finding-item severity-${finding.severity}`}>
                        <div className="finding-top">
                          <span className={`severity-tag severity-${finding.severity}`}>P{REVIEW_PRIORITY[finding.severity]} · {SEVERITY_LABELS[finding.severity]}</span>
                          {(finding.file || finding.line) && (
                            <code>{[finding.file, finding.line].filter(Boolean).join(':')}</code>
                          )}
                        </div>
                        <p className="finding-issue">{finding.issue}</p>
                        {finding.reason && <p>原因：{finding.reason}</p>}
                        {finding.impact && <p>影响：{finding.impact}</p>}
                        {finding.verification && <p>建议验证：{finding.verification}</p>}
                        <p className="finding-suggestion">建议：{finding.suggestion}</p>
                      </li>
                    ))}
                  </ul>
                )}
                {current.report.verificationNotes && (
                  <p className="review-notes">验证覆盖观察：{current.report.verificationNotes}</p>
                )}
                {current.report.limitations && <p className="review-notes">审查限制：{current.report.limitations}</p>}
              </>
            )}
            {current.reportPath && <p className="review-notes">报告已留存：<code>{current.reportPath}</code></p>}
            {current.output && (
              <details className="review-raw">
                <summary>查看审查 Agent 原始输出</summary>
                <pre>{current.output}</pre>
              </details>
            )}
          </div>
        </div>
      ) : (
        <div className="detail-card review-empty-card">
          <FileSearch size={22} strokeWidth={1.5} />
          <p>暂无审查记录</p>
          <small>点击上方「启动代码审查」运行一次只读代码检查。</small>
        </div>
      )}
    </section>
  )
}
