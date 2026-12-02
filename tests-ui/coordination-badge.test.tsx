import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createDemoBoard } from '../src/data'
import { CoordinationBadge } from '../src/components/CoordinationBadge'
import { TaskCard } from '../src/components/TaskCard'
import { ListView } from '../src/components/ListView'

afterEach(cleanup)
const fixture = () => {
  const board = createDemoBoard()
  board.tasks = board.tasks.slice(0, 2).map((task) => ({ ...task, projectId: board.projects[0].id }))
  board.tasks[0].coordination = { handoff: { ready: true, summary: '接口已交付' } }
  board.tasks[1].coordination = { dependencies: [{ taskId: board.tasks[0].id, readyWhen: 'handoff', requirement: '查询接口' }] }
  return board
}

it('无协调数据不增加摘要；已满足仅代表协调条件，不授予执行权限', () => {
  const board = createDemoBoard()
  const { rerender } = render(<CoordinationBadge task={board.tasks[0]} board={board} onOpen={vi.fn()} />)
  expect(screen.queryByRole('button')).toBeNull()
  const coordinated = fixture()
  rerender(<CoordinationBadge task={coordinated.tasks[1]} board={coordinated} onOpen={vi.fn()} />)
  expect(screen.getByRole('button').textContent).toContain('协调条件已满足')
  expect(screen.getByRole('button').title).toContain('执行仍须人工授权')
})

for (const mode of ['card', 'list'] as const) {
  it(`${mode} 摘要使用筛选外前置，撤销及删除即时恢复等待；入口只打开详情`, () => {
    const board = fixture()
    const target = board.tasks[1]
    const open = vi.fn(), outer = vi.fn()
    const view = () => <div onClick={outer}>{mode === 'card'
      ? <TaskCard task={target} coordinationBoard={board} codexModels={[]} nowTick={0} onOpen={open} onDrag={vi.fn()} onTrash={vi.fn()} />
      : <ListView filtered={[target]} coordinationBoard={board} projects={board.projects} codexModels={[]} hasFilters onOpenTask={open} onTrashTask={vi.fn()} onResetFilters={vi.fn()} onNewTask={vi.fn()} />}</div>
    const { rerender } = render(view())
    fireEvent.click(screen.getByRole('button', { name: /交接：协调条件已满足/ }))
    expect(open).toHaveBeenCalledOnce(); expect(outer).not.toHaveBeenCalled()
    board.tasks[0].coordination!.handoff!.ready = false
    rerender(view())
    expect(screen.getByRole('button', { name: /交接：协调待处理 1/ }).title).toContain('等待交接就绪')
    board.tasks.shift()
    rerender(view())
    expect(screen.getByRole('button', { name: /交接：协调待处理 1/ }).title).toContain('不存在')
  })
}

it('步骤阻塞不伪装整卡等待；决定冲突撤销后解除等待', () => {
  const board = fixture()
  const target = board.tasks[1]
  target.coordination!.blockers = [{ id: 'b1', kind: 'code', scope: 'step', affectedWork: '导出', reason: '接口待交付', owner: '主管', resolution: '确认接口', status: 'open' }]
  const decision = { id: 'd1', topic: '字段', conclusion: 'A', status: 'confirmed' as const }
  target.coordination!.decisions = [decision]
  board.tasks[0].coordination!.decisions = [{ ...decision, conclusion: 'B' }]
  const { rerender } = render(<CoordinationBadge task={target} board={board} onOpen={vi.fn()} />)
  expect(screen.getByRole('button').textContent).toContain('步骤阻塞 1')
  expect(screen.getByRole('button').title).toContain('决定存在冲突')
  board.tasks[0].coordination!.decisions![0].status = 'withdrawn'
  rerender(<CoordinationBadge task={target} board={board} onOpen={vi.fn()} />)
  expect(screen.getByRole('button').textContent).toContain('协调条件已满足')
})

it('同组来源移入垃圾箱后摘要提醒核对，不沿用已删除来源决定', () => {
  const board = fixture()
  const target = board.tasks[1]
  target.coordination = { group: '迁移' }
  board.tasks[0].coordination = { group: '迁移', decisions: [{ id: 'd1', topic: '字段', conclusion: '旧来源决定', status: 'confirmed' }] }
  const { rerender } = render(<CoordinationBadge task={target} board={board} onOpen={vi.fn()} />)
  expect(screen.getByRole('button').textContent).toContain('确认决定 1')
  board.trashedTasks = [{ ...board.tasks.shift()!, trashedAt: Date.now() }]
  rerender(<CoordinationBadge task={target} board={board} onOpen={vi.fn()} />)
  expect(screen.getByRole('button').textContent).toContain('交接提醒 1')
  expect(screen.getByRole('button').textContent).not.toContain('确认决定 1')
  expect(screen.getByRole('button').title).toContain('不再自动沿用')
})

it('无协调信息的旧任务直接跳过规则计算，不扫描全台账', () => {
  const board = createDemoBoard()
  const task = board.tasks[0]
  Object.defineProperty(board, 'tasks', { get: () => { throw new Error('无协调任务不应读取全台账') } })
  render(<CoordinationBadge task={task} board={board} onOpen={vi.fn()} />)
  expect(screen.queryByRole('button')).toBeNull()
})
