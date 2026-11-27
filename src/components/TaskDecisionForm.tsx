import { useEffect, useRef, useState } from 'react'
import { MAX_COMMENT_TEXT, STATUSES, TASK_DECISIONS, type Task, type TaskDecision } from '../data'

export function TaskDecisionForm({
  task,
  decision,
  onSubmit,
  onCancel,
}: {
  task: Task
  decision: TaskDecision
  onSubmit: (note: string, allowIncomplete: boolean) => Promise<boolean>
  onCancel: () => void
}) {
  const [note, setNote] = useState('')
  const [allowIncomplete, setAllowIncomplete] = useState(false)
  const [error, setError] = useState('')
  const noteRef = useRef<HTMLTextAreaElement>(null)
  const action = TASK_DECISIONS[decision]
  const unchecked = task.checklist.filter((item) => !item.checked).length
  const needsConfirmation = decision === 'acceptance_pass' && unchecked > 0
  const noteLabel = action.needsReason ? '退回原因' : decision === 'review_pass' ? '审查意见' : '验收意见'

  useEffect(() => { noteRef.current?.focus() }, [])
  useEffect(() => { setAllowIncomplete(false) }, [task.checklist])

  return (
    <form
      className="decision-form"
      aria-label={`${action.label}操作`}
      onSubmit={async (e) => {
        e.preventDefault()
        if (action.needsReason && !note.trim()) {
          setError('请填写退回原因，说明需要修改的内容。')
          return
        }
        if (needsConfirmation && !allowIncomplete) {
          setError(`还有 ${unchecked} 项验收条件未完成，请先完成清单或勾选确认。`)
          return
        }
        await onSubmit(note.trim(), allowIncomplete)
      }}
    >
      <label className="field">
        <span>{noteLabel}<small>{action.needsReason ? '必填' : '选填'}</small></span>
        <textarea
          ref={noteRef}
          rows={3}
          maxLength={MAX_COMMENT_TEXT}
          placeholder={action.needsReason ? '说明未通过的原因和需要修改的内容…' : '补充检查范围、验证结果或交付说明…'}
          value={note}
          onChange={(e) => { setNote(e.target.value); setError('') }}
        />
      </label>
      {needsConfirmation && (
        <div className="acceptance-warning">
          <strong>还有 {unchecked} 项验收条件未完成</strong>
          <label>
            <input
              type="checkbox"
              checked={allowIncomplete}
              onChange={(e) => { setAllowIncomplete(e.target.checked); setError('') }}
            />
            我已确认未完成项，仍要验收通过
          </label>
        </div>
      )}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="decision-actions">
        <span>确认后移至「{STATUSES.find((s) => s.id === action.to)!.label}」，意见将保存到任务动态。</span>
        <div className="footer-actions">
          <button className="button secondary" type="button" onClick={onCancel}>取消</button>
          <button className={`button ${action.needsReason ? 'danger' : 'primary'}`} type="submit">
            {action.needsReason ? '确认退回' : `确认${action.label}`}
          </button>
        </div>
      </div>
    </form>
  )
}
