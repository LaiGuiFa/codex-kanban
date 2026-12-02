import { ListChecks, Plus, Search, Trash2 } from 'lucide-react'
import { modelLabel, STATUSES, taskProject, type Project, type Task } from '../data'
import type { CodexModel } from '../codex-types'
import { ProjectDot, relativeTime, STATUS_ICONS, UrgencyMark } from './ui'
import type { ExecutionSummary } from '../execution-overview'
import { ExecutionBadge } from './ExecutionBadge'
import { CoordinationBadge } from './CoordinationBadge'
import type { BoardData } from '../data'

export function ListView({
  filtered,
  projects,
  codexModels,
  hasFilters,
  onOpenTask,
  executions = [],
  coordinationBoard,
  onOpenExecution,
  onTrashTask,
  onResetFilters,
  onNewTask,
}: {
  filtered: Task[]
  projects: Project[]
  codexModels: CodexModel[]
  hasFilters: boolean
  onOpenTask: (id: string) => void
  executions?: ExecutionSummary[]
  coordinationBoard?: Pick<BoardData, 'tasks' | 'trashedTasks'>
  onOpenExecution?: (id: string) => void
  onTrashTask: (id: string) => void
  onResetFilters: () => void
  onNewTask: () => void
}) {
  return (
    <div className="task-table-wrap">
      <table className="task-table">
        <thead>
          <tr>
            <th>任务</th>
            <th>状态</th>
            <th>所属项目</th>
            <th>紧急程度</th>
            <th>验收</th>
            <th>模型</th>
            <th>最近更新</th>
            <th className="table-action-col" aria-label="快捷操作" />
          </tr>
        </thead>
        <tbody>
          {filtered.map((task) => {
            const s = STATUSES.find((entry) => entry.id === task.status)!
            const Icon = STATUS_ICONS[task.status]
            const checkedCount = task.checklist.filter((item) => item.checked).length
            return (
              <tr key={task.id} className="table-row-interactive" onClick={() => onOpenTask(task.id)}>
                <td>
                  <button
                    type="button"
                    className="table-task"
                    onClick={(e) => {
                      e.stopPropagation()
                      onOpenTask(task.id)
                    }}
                  >
                    <span className="task-id">{task.id}</span>
                    <strong>{task.title}</strong>
                  </button>
                  <ExecutionBadge summary={executions.find((entry) => entry.taskId === task.id)} onOpen={() => (onOpenExecution ?? onOpenTask)(task.id)} />
                  <CoordinationBadge task={task} board={coordinationBoard} onOpen={() => onOpenTask(task.id)} />
                </td>
                <td>
                  <span className="status-pill" style={{ color: s.color }}>
                    <Icon size={12} />
                    {s.label}
                  </span>
                </td>
                <td>
                  <ProjectDot project={taskProject(task, projects)} />
                </td>
                <td>
                  <UrgencyMark value={task.urgency} />
                </td>
                <td>
                  {task.checklist.length > 0 ? (
                    <span className={`card-chip ${checkedCount === task.checklist.length ? 'is-done' : ''}`}>
                      <ListChecks size={11} />
                      {checkedCount}/{task.checklist.length}
                    </span>
                  ) : (
                    <span className="muted">—</span>
                  )}
                </td>
                <td className="muted">{modelLabel(task.modelId, codexModels)}</td>
                <td className="muted">{relativeTime(task.updatedAt)}</td>
                <td className="table-action-cell">
                  <button
                    type="button"
                    className="icon-button table-trash-btn"
                    aria-label={`将 ${task.id} 移入垃圾箱`}
                    title="移入垃圾箱（可随时还原）"
                    onClick={(e) => {
                      e.stopPropagation()
                      onTrashTask(task.id)
                    }}
                  >
                    <Trash2 size={14} />
                  </button>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
      {!filtered.length && (
        <div className="table-empty">
          <Search size={24} />
          <strong>{hasFilters ? '没有找到匹配的任务' : '当前还没有任务'}</strong>
          {hasFilters ? (
            <button className="button secondary compact-btn" onClick={onResetFilters}>
              清除筛选
            </button>
          ) : (
            <button className="button primary compact-btn" onClick={onNewTask}>
              <Plus size={14} />新建第一条任务
            </button>
          )}
        </div>
      )}
    </div>
  )
}
