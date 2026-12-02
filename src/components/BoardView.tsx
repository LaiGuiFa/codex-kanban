import type { CSSProperties } from 'react'
import { Plus } from 'lucide-react'
import { MAX_IN_PROGRESS_TASKS, STATUSES, taskProject, type Project, type Status, type Task } from '../data'
import type { CodexModel, CodexQueueSnapshot } from '../codex-types'
import { DRAG_TYPE, STATUS_ICONS } from './ui'
import { TaskCard } from './TaskCard'
import type { ExecutionSummary } from '../execution-overview'
import type { BoardData } from '../data'

export function BoardView({
  filtered,
  projects,
  codexModels,
  queueStatus,
  nowTick,
  dragId,
  dropStatus,
  hasFilters,
  onSetDragId,
  onSetDropStatus,
  onSetDropTrash,
  onMoveTask,
  onOpenTask,
  executions = [],
  coordinationBoard,
  onOpenExecution,
  onTrashTask,
  onQuickAdd,
  onResetFilters,
}: {
  filtered: Task[]
  projects: Project[]
  codexModels: CodexModel[]
  queueStatus: CodexQueueSnapshot | null
  nowTick: number
  dragId: string | null
  dropStatus: Status | null
  hasFilters: boolean
  onSetDragId: (id: string | null) => void
  onSetDropStatus: (status: Status | null) => void
  onSetDropTrash: (value: boolean) => void
  onMoveTask: (id: string, status: Status) => void
  onOpenTask: (id: string) => void
  executions?: ExecutionSummary[]
  coordinationBoard?: Pick<BoardData, 'tasks' | 'trashedTasks'>
  onOpenExecution?: (id: string) => void
  onTrashTask: (id: string) => void
  onQuickAdd: (status: Status) => void
  onResetFilters: () => void
}) {
  return (
    <div className="board-scroll">
      <div className="kanban-board">
        {STATUSES.map((status) => {
          const tasks = filtered.filter((t) => t.status === status.id)
          const Icon = STATUS_ICONS[status.id]
          const canQuickAdd = status.id === 'saved' || status.id === 'todo'
          return (
            <section
              key={status.id}
              className={`kanban-column ${dragId && dropStatus === status.id ? 'drop-active' : ''}`}
              style={{ '--column-color': status.color } as CSSProperties}
              aria-label={`${status.label}队列`}
              onDragOver={(e) => {
                if (e.dataTransfer.types.includes(DRAG_TYPE)) {
                  e.preventDefault()
                  e.dataTransfer.dropEffect = 'move'
                  onSetDropStatus(status.id)
                }
              }}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) onSetDropStatus(null)
              }}
              onDrop={(e) => {
                e.preventDefault()
                const id = e.dataTransfer.getData(DRAG_TYPE)
                if (id) onMoveTask(id, status.id)
                onSetDragId(null)
                onSetDropStatus(null)
              }}
            >
              <header className="column-header">
                <span className="column-status-icon">
                  <Icon size={14} />
                </span>
                <h2>{status.label}</h2>
                <span className="column-count">{status.id === 'in_progress' ? `${tasks.length}/${MAX_IN_PROGRESS_TASKS}` : tasks.length}</span>
                {canQuickAdd && (
                  <button
                    className="icon-button column-plus"
                    aria-label={`在${status.label}中新建任务`}
                    title={`在「${status.label}」新建任务`}
                    onClick={() => onQuickAdd(status.id)}
                  >
                    <Plus size={14} />
                  </button>
                )}
              </header>
              <p className="column-hint">{status.hint}</p>
              <div className="column-tasks">
                {tasks.map((task) => (
                  <TaskCard
                    key={task.id}
                    task={task}
                    project={taskProject(task, projects)}
                    codexModels={codexModels}
                    execution={executions.find((entry) => entry.taskId === task.id)}
                    coordinationBoard={coordinationBoard}
                    onOpenExecution={() => (onOpenExecution ?? onOpenTask)(task.id)}
                    queueInfo={queueStatus?.queuedRuns.find((entry) => entry.taskId === task.id)}
                    nowTick={nowTick}
                    isDragging={dragId === task.id}
                    onOpen={() => onOpenTask(task.id)}
                    onDrag={(id) => {
                      onSetDragId(id)
                      if (!id) {
                        onSetDropStatus(null)
                        onSetDropTrash(false)
                      }
                    }}
                    onTrash={() => onTrashTask(task.id)}
                  />
                ))}
                {tasks.length === 0 && (
                  <div className="column-empty">
                    <span>{hasFilters ? '无匹配任务' : '暂无任务'}</span>
                    {hasFilters ? (
                      <button type="button" onClick={onResetFilters}>清除筛选</button>
                    ) : (
                      <small>{dragId ? '松手放入此列' : '拖动卡片到这里'}</small>
                    )}
                  </div>
                )}
              </div>
              {canQuickAdd && (
                <button className="column-add" onClick={() => onQuickAdd(status.id)}>
                  <Plus size={14} />
                  <span>添加任务</span>
                </button>
              )}
            </section>
          )
        })}
      </div>
    </div>
  )
}
