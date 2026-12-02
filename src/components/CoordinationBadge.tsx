import type { BoardData, Task } from '../data'
import { coordinationContext } from '../task-coordination'

export function CoordinationBadge({ task, board, onOpen }: {
  task: Task
  board?: Pick<BoardData, 'tasks' | 'trashedTasks'>
  onOpen: () => void
}) {
  if (!board || !task.coordination) return null
  const context = coordinationContext(task, board)
  const group = task.coordination?.group?.trim()
  const handoff = task.coordination?.handoff
  const steps = context.blockers.filter((entry) => entry.scope === 'step' && entry.status === 'open').length
  const confirmed = context.decisions.filter((entry) => entry.status === 'confirmed').length
  if (!group && !handoff && !context.dependencies.length && !context.blockers.length && !context.decisions.length && !context.warnings.length) return null
  const waiting = context.startBlockers.length
  const label = [
    waiting ? `协调待处理 ${waiting}` : '协调条件已满足',
    group,
    context.dependencies.length ? `前置 ${context.dependencies.filter((entry) => entry.satisfied).length}/${context.dependencies.length}` : '',
    confirmed ? `确认决定 ${confirmed}` : '',
    steps ? `步骤阻塞 ${steps}` : '',
    context.warnings.length ? `交接提醒 ${context.warnings.length}` : '',
    handoff ? `本卡交接${handoff.ready ? '已确认' : '待确认'}` : '',
  ].filter(Boolean).join(' · ')
  return <button type="button" className={`coordination-badge ${waiting ? 'is-waiting' : ''}`} aria-label={`查看 ${task.id} 交接：${label}`}
    title={[label, ...context.startBlockers, ...context.warnings, '仅表示协调条件；执行仍须人工授权及目录、权限等核验。'].join('\n')}
    onClick={(event) => { event.stopPropagation(); onOpen() }}>{label}</button>
}
