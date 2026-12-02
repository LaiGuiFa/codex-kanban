import { MAX_COMMENT_TEXT } from '../data'
import { DIFF_MODE_LABELS, formatDiffFeedback, type DiffFeedback } from '../diff-feedback'

export function DiffFeedbackEditor({ items, busy, error, onChange, onCheck, onSave, onContinue }: {
  items: DiffFeedback[]
  busy: boolean
  error: string
  onChange: (items: DiffFeedback[]) => void
  onCheck: () => void
  onSave: () => void
  onContinue: () => void
}) {
  if (!items.length) return null
  const preview = formatDiffFeedback(items)
  return <section className="diff-feedback-editor detail-card" aria-label="行内反馈草稿">
    <h4>行内反馈草稿（{items.length}/20）</h4>
    <p>仅在当前任务详情会话内保留。保存评论或填入续聊均由人工操作，不会自动执行。</p>
    {items.map((item, index) => <div key={item.id} className="diff-feedback-item">
      <strong>{item.path} · {DIFF_MODE_LABELS[item.mode]} · {item.side === 'old' ? '旧' : '新'}侧:{item.line}</strong>
      <p role="status">{item.state === 'current' ? '差异已核对；导出前将再次检查。' : item.state === 'stale' ? '意见已过期：原上下文保留，请重新定位后删除旧意见。' : '差异尚未核对或读取失败，暂不能导出。'}</p>
      <pre>{item.hunk}{'\n'}{item.context}</pre>
      <label className="field"><span>意见 {index + 1}</span><textarea aria-label={`意见 ${index + 1}`} value={item.comment} maxLength={1000} rows={2} disabled={busy} onChange={(e) => onChange(items.map((entry) => entry.id === item.id ? { ...entry, comment: e.target.value } : entry))} /></label>
      <button type="button" className="text-button" disabled={busy} onClick={() => onChange(items.filter((entry) => entry.id !== item.id))}>删除意见 {index + 1}</button>
    </div>)}
    <details><summary>预览汇总草稿（{preview.length} 字；评论上限 {MAX_COMMENT_TEXT} 字）</summary><pre className="diff-feedback-preview">{preview}</pre></details>
    <div className="coordination-actions">
      <button type="button" className="button secondary" disabled={busy} onClick={onCheck}>核对意见版本</button>
      <button type="button" className="button secondary" disabled={busy} onClick={onSave}>保存为任务评论</button>
      <button type="button" className="button secondary" disabled={busy} onClick={onContinue}>填入续聊草稿</button>
    </div>
    {error && <p className="form-error" role="alert">{error}</p>}
  </section>
}
