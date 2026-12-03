import {
  CheckCheck,
  Clock3,
  GripVertical,
  ListChecks,
  MessageSquare,
  Paperclip,
  Sparkles,
  Trash2,
} from 'lucide-react'
import { modelLabel, type Project, type Task } from '../data'
import type { CodexModel, CodexQueueSnapshot } from '../codex-types'
import { DRAG_TYPE, formatCooldown, ProjectDot, relativeTime, UrgencyMark } from './ui'
import type { ExecutionSummary } from '../execution-overview'
import { ExecutionBadge } from './ExecutionBadge'
import { CoordinationBadge } from './CoordinationBadge'
import type { BoardData } from '../data'

export function TaskCard({
  task,
  project,
  codexModels,
  queueInfo,
  execution,
  coordinationBoard,
  onOpenExecution,
  nowTick,
  isDragging = false,
  stacked = false,
  onOpen,
  onDrag,
  onTrash,
}: {
  task: Task
  project?: Project
  codexModels: CodexModel[]
  queueInfo?: CodexQueueSnapshot['queuedRuns'][number]
  execution?: ExecutionSummary
  coordinationBoard?: Pick<BoardData, 'tasks' | 'trashedTasks'>
  onOpenExecution?: () => void
  nowTick: number
  isDragging?: boolean
  stacked?: boolean
  onOpen: () => void
  onDrag: (id: string | null) => void
  onTrash: () => void
}) {
  const checked = task.checklist.filter((item) => item.checked).length
  const totalChecklist = task.checklist.length
  const attachmentCount = task.attachments?.length ?? 0
  const commentCount = task.activity.filter((event) => event.kind === 'comment').length
  const summaryLine = task.description.trim()
  const checklistPending = (task.status === 'in_review' || task.status === 'in_acceptance') && checked < totalChecklist
  const checklistDone = totalChecklist > 0 && checked === totalChecklist
  const hasAttention = Boolean(
    checklistPending ||
    queueInfo ||
    (execution && (
      execution.pendingApprovalCount > 0 ||
      execution.status === 'failed' ||
      execution.status === 'waiting_approval' ||
      execution.status === 'running'
    )),
  )

  return (
    <article
      className={[
        'task-card',
        stacked ? 'is-stacked-card' : '',
        task.status === 'done' ? 'completed-card' : '',
        task.urgency === 'urgent' && task.status !== 'done' ? 'urgent-card' : '',
        isDragging ? 'is-dragging' : '',
      ].filter(Boolean).join(' ')}
      tabIndex={0}
      role="button"
      aria-label={`查看任务 ${task.id} ${task.title}`}
      draggable
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onOpen()
        }
      }}
      onDragStart={(e) => {
        e.dataTransfer.setData(DRAG_TYPE, task.id)
        e.dataTransfer.effectAllowed = 'move'
        onDrag(task.id)
      }}
      onDragEnd={() => onDrag(null)}
    >
      <div className="card-top">
        <span
          className="card-project-dot"
          style={{ backgroundColor: project?.color ?? '#8b929a' }}
          aria-hidden="true"
        />
        <span className="task-id">{task.id}</span>
        {hasAttention && <span className="card-attention-dot" aria-hidden="true" />}
        <UrgencyMark value={task.urgency} />
        <button
          type="button"
          className="icon-button card-trash-btn"
          aria-label={`将 ${task.id} 移入垃圾箱`}
          title="移入垃圾箱（可随时还原）"
          draggable={false}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation()
            onTrash()
          }}
        >
          <Trash2 size={13} />
        </button>
        <GripVertical className="drag-handle" size={14} />
      </div>

      <h3>{task.title}</h3>

      <div className="card-stack-body">
        <div className="card-stack-body-inner">
          <ExecutionBadge summary={execution} onOpen={onOpenExecution ?? onOpen} />
          <CoordinationBadge task={task} board={coordinationBoard} onOpen={onOpen} />

          {summaryLine && <p className="card-description">{summaryLine}</p>}

          <div className="card-meta-row">
            <ProjectDot project={project} />
            {totalChecklist > 0 && (
              <span className={`card-chip ${checklistPending ? 'is-warn' : checklistDone ? 'is-done' : ''}`} title="验收清单进度">
                <ListChecks size={11} />
                {checked}/{totalChecklist}
              </span>
            )}
            {attachmentCount > 0 && (
              <span className="card-chip" title={`${attachmentCount} 个附件`}>
                <Paperclip size={11} />
                {attachmentCount}
              </span>
            )}
            {commentCount > 0 && (
              <span className="card-chip" title={`${commentCount} 条评论`}>
                <MessageSquare size={11} />
                {commentCount}
              </span>
            )}
          </div>

          {queueInfo && (
            <span className="card-queue-badge" title={queueInfo.reason}>
              <Clock3 size={11} />排队第 {queueInfo.position} 位{queueInfo.earliestStartAt ? ` · ${formatCooldown(queueInfo.earliestStartAt, nowTick)}` : ''}
            </span>
          )}

          <div className="card-footer">
            <span className="card-model" title={modelLabel(task.modelId, codexModels)}>
              <Sparkles size={11} />
              <span>{modelLabel(task.modelId, codexModels)}</span>
            </span>
            <span className="card-age">
              {task.status === 'done' ? <CheckCheck size={12} /> : <Clock3 size={11} />}
              {relativeTime(task.updatedAt)}
            </span>
          </div>
        </div>
      </div>
    </article>
  )
}
