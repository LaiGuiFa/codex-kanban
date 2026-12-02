import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { TaskCoordinationPanel } from '../src/components/TaskCoordinationPanel'
import { createDemoBoard } from '../src/data'

afterEach(cleanup)

function fixture() {
  const board = createDemoBoard()
  const source = board.tasks[0]
  const task = board.tasks[1]
  task.projectId = source.projectId
  task.version = 4
  source.coordination = { group: '质控迁移', decisions: [{ id: 'C4', topic: '号码字段', conclusion: '仅传 vtPatno', status: 'confirmed' }] }
  task.coordination = { group: '质控迁移', blockers: [{ id: 'C3', kind: 'decision', scope: 'step', affectedWork: '结果编辑', reason: '默认项待确认', owner: '业务负责人', resolution: '确认默认项', status: 'open' }] }
  return { board, task, source, onSave: vi.fn(async () => true), onOpenTask: vi.fn() }
}

it('显示共享决定来源及局部阻塞，能跳回来源卡且不把步骤阻塞显示成整卡等待', () => {
  const f = fixture()
  render(<TaskCoordinationPanel {...f} />)
  expect(screen.getByText('仅传 vtPatno')).toBeTruthy()
  expect(screen.getByText('仅步骤阻塞：结果编辑')).toBeTruthy()
  expect(screen.queryByRole('status')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: `来源：${f.source.id}（在来源卡修改或撤销）` }))
  expect(f.onOpenTask).toHaveBeenCalledWith(f.source.id)
  expect(f.onSave).not.toHaveBeenCalled()
})

it('保存使用打开草稿时的任务版本，失败保留草稿；实时更新后禁止旧稿覆盖并可重新载入', async () => {
  const f = fixture()
  f.onSave.mockResolvedValueOnce(false)
  const view = render(<TaskCoordinationPanel {...f} />)
  fireEvent.click(screen.getByRole('button', { name: '管理交接' }))
  fireEvent.change(screen.getByLabelText('任务组名称'), { target: { value: '人工草稿' } })
  fireEvent.click(screen.getByRole('button', { name: '保存交接信息' }))
  await waitFor(() => expect(f.onSave).toHaveBeenCalledWith(expect.objectContaining({ group: '人工草稿' }), 4))
  await waitFor(() => expect(screen.getByRole('button', { name: '保存交接信息' }).matches(':disabled')).toBe(false))
  const task = { ...f.task, version: 5, coordination: { ...f.task.coordination, group: '新的人工决定' } }
  view.rerender(<TaskCoordinationPanel {...f} task={task} />)
  expect((screen.getByLabelText('任务组名称') as HTMLInputElement).value).toBe('人工草稿')
  expect(screen.getByRole('alert').textContent).toContain('草稿仍保留')
  expect(screen.getByRole('button', { name: '保存交接信息' }).matches(':disabled')).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: '重新载入（放弃当前草稿）' }))
  expect((screen.getByLabelText('任务组名称') as HTMLInputElement).value).toBe('新的人工决定')
  fireEvent.click(screen.getByRole('button', { name: '保存交接信息' }))
  await waitFor(() => expect(f.onSave).toHaveBeenLastCalledWith(expect.objectContaining({ group: '新的人工决定' }), 5))
})

it('已保存的决定可撤销、阻塞可解除；新增阻塞默认仅步骤且未补全不能保存', async () => {
  const f = fixture()
  f.task.coordination!.decisions = structuredClone(f.source.coordination!.decisions)
  render(<TaskCoordinationPanel {...f} />)
  fireEvent.click(screen.getByRole('button', { name: '管理交接' }))
  expect(screen.queryByRole('button', { name: '移除未保存决定' })).toBeNull()
  fireEvent.change(screen.getByLabelText('决定状态'), { target: { value: 'withdrawn' } })
  fireEvent.change(screen.getByLabelText('阻塞状态'), { target: { value: 'resolved' } })
  fireEvent.click(screen.getByRole('button', { name: '保存交接信息' }))
  await waitFor(() => expect(f.onSave).toHaveBeenCalledWith(expect.objectContaining({
    decisions: [expect.objectContaining({ status: 'withdrawn' })], blockers: [expect.objectContaining({ status: 'resolved' })],
  }), 4))
  await screen.findByRole('button', { name: '管理交接' })
  fireEvent.click(screen.getByRole('button', { name: '管理交接' }))
  fireEvent.click(screen.getByRole('button', { name: '添加阻塞说明' }))
  expect((screen.getAllByLabelText('影响范围')[1] as HTMLSelectElement).value).toBe('step')
  expect(screen.getByRole('button', { name: '保存交接信息' }).matches(':disabled')).toBe(true)
})
