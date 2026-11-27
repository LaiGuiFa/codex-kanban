import { createContext, useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  CircleCheck,
  CircleDashed,
  Clock3,
  Code2,
  Inbox,
  ShieldCheck,
  X,
} from 'lucide-react'
import { URGENCIES, type Project, type Urgency } from '../data'

export const STATUS_ICONS = {
  saved: Inbox,
  todo: CircleDashed,
  in_progress: Clock3,
  in_review: Code2,
  in_acceptance: ShieldCheck,
  done: CircleCheck,
}

export const DRAG_TYPE = 'application/x-kanban-task'
export const SavingContext = createContext(false)

export function formatCooldown(target?: number, now = Date.now()): string {
  if (!target) return ''
  const remain = Math.max(0, Math.ceil((target - now) / 1000))
  const m = Math.floor(remain / 60)
  const s = remain % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

export function relativeTime(time: number): string {
  const minutes = Math.max(0, Math.floor((Date.now() - time) / 60_000))
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  if (minutes < 1_440) return `${Math.floor(minutes / 60)} 小时前`
  return `${Math.floor(minutes / 1_440)} 天前`
}

export function UrgencyMark({ value, withLabel = true }: { value: Urgency; withLabel?: boolean }) {
  const Icon = value === 'urgent' ? ArrowUp : value === 'relaxed' ? ArrowDown : ArrowRight
  return (
    <span className={`urgency urgency-${value}`} title={URGENCIES[value]}>
      <Icon size={12} />
      {withLabel && URGENCIES[value]}
    </span>
  )
}

export function ProjectDot({ project }: { project?: Project }) {
  return (
    <span className="project-label">
      <i style={{ backgroundColor: project?.color ?? '#8b929a' }} />
      {project?.name ?? '未分配项目'}
    </span>
  )
}

export function Modal({
  children,
  title,
  subtitle,
  headerMeta,
  headerActions,
  onClose,
  className = '',
  feedback,
  unavailable = false,
}: {
  children: ReactNode
  title: string
  subtitle?: string
  headerMeta?: ReactNode
  headerActions?: ReactNode
  onClose: () => void
  className?: string
  feedback?: string
  unavailable?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const saving = useContext(SavingContext)
  const [copyMessage, setCopyMessage] = useState('')
  const titleId = useId()
  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    const target =
      dialog.querySelector<HTMLElement>('[data-autofocus]') ??
      dialog.querySelector<HTMLInputElement>('input:not([type="radio"]):not([type="checkbox"]):not([type="hidden"]):not([type="file"])')
    target?.focus()
    return () => dialog.close()
  }, [])
  return (
    <dialog
      ref={ref}
      className={`modal ${className}`}
      aria-labelledby={titleId}
      aria-busy={saving}
      onCancel={(e) => { if (e.target !== e.currentTarget) return; if (saving) e.preventDefault(); else onClose() }}
      onClick={(e) => {
        if (saving) return
        if (e.target === e.currentTarget) {
          const r = e.currentTarget.getBoundingClientRect()
          if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)
            onClose()
        }
      }}
    >
      <header className="modal-header">
        <div className="modal-header-main">
          {headerMeta && <div className="modal-header-meta">{headerMeta}</div>}
          <h2 id={titleId}>{title}</h2>
          {subtitle && <p className="modal-subtitle">{subtitle}</p>}
        </div>
        <div className="modal-header-actions">
          {headerActions}
          <button type="button" className="icon-button close-button" aria-label="关闭弹窗" onClick={onClose} disabled={saving}>
            <X size={18} />
          </button>
        </div>
      </header>
      {feedback && (
        <div className="modal-feedback" role="alert">
          {feedback}
        </div>
      )}
      {unavailable && (
        <div className="modal-feedback">
          <button type="button" className="button secondary" onClick={async () => {
            const text = Array.from(ref.current?.querySelectorAll('textarea') ?? []).map((input) => input.value).filter(Boolean).join('\n\n')
            try { await navigator.clipboard.writeText(text); setCopyMessage(text ? '草稿已复制' : '没有未提交的文字草稿') }
            catch { setCopyMessage('无法写入剪贴板；请保留此窗口并使用鼠标选择草稿。') }
          }}>复制草稿</button>
          <span role="status">{copyMessage}</span>
        </div>
      )}
      <fieldset className="modal-fields" disabled={saving || unavailable}>{children}</fieldset>
    </dialog>
  )
}
