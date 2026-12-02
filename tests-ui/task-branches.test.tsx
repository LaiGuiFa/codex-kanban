import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { TaskForm } from '../src/components/TaskForm'
import { TaskDetail } from '../src/components/TaskDetail'
import { serviceRequest } from '../src/api'
import { createDemoBoard, type Task, type TaskDraft } from '../src/data'
import type { GitBranches } from '../src/git-types'
import { clearUiPreferences } from '../src/ui-preferences'

vi.mock('../src/api', async (importOriginal) => ({ ...await importOriginal<typeof import('../src/api')>(), serviceRequest: vi.fn() }))
vi.mock('../src/CodexPanel', () => ({ CodexPanel: () => null }))
vi.mock('../src/ReviewPanel', () => ({ ReviewPanel: () => null }))

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', '') }
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open') }
})
afterEach(() => { cleanup(); clearUiPreferences(); vi.resetAllMocks() })

const demo = createDemoBoard()
const projects = demo.projects.map((project, index) => ({ ...project, path: `C:\\branch-project-${index}` }))
const ready: GitBranches = { state: 'ready', currentBranch: 'main', branches: ['feature/中文', 'main'] }
const formProps = {
  projects, codexModels: [], modelsLoading: false, modelsError: '', onRefreshModels: vi.fn(),
  initialStatus: 'todo' as const, onClose: vi.fn(), onAttachmentBusy: vi.fn(),
}
const request = vi.mocked(serviceRequest)

it('KB-017：创建默认当前分支，选择本地分支后保存，编辑及详情显示同一绑定', async () => {
  request.mockResolvedValue(ready)
  const user = userEvent.setup()
  const onSave = vi.fn()
  const view = render(<TaskForm {...formProps} onSave={onSave} />)
  const select = await screen.findByRole('combobox', { name: '目标分支' }) as HTMLSelectElement
  expect(select.value).toBe('main')
  expect(screen.getByText('当前分支：main')).toBeTruthy()
  await user.type(screen.getByPlaceholderText(/一句话说清要做什么/), '分支选择测试')
  await user.selectOptions(select, 'feature/中文')
  await user.click(screen.getByRole('button', { name: /创建任务/ }))
  const draft = onSave.mock.calls[0][0] as TaskDraft
  expect(draft.targetBranch).toBe('feature/中文')
  expect(onSave.mock.calls[0][1]).toBe('todo')
  const task: Task = { ...demo.tasks[0], ...draft, status: 'todo', id: 'branch-task' }
  view.unmount()
  const edit = render(<TaskForm {...formProps} task={task} onSave={onSave} />)
  expect((await screen.findByRole('combobox', { name: '目标分支' }) as HTMLSelectElement).value).toBe('feature/中文')
  expect(request).toHaveBeenLastCalledWith('/api/projects/kanban/git/branches?taskId=branch-task')
  edit.unmount()
  render(<TaskDetail task={task} project={projects[0]} codexModels={[]} onModelsLoaded={vi.fn()} onClose={vi.fn()} onEdit={vi.fn()} onMove={vi.fn()} onDelete={vi.fn()} decision={null} onRequestDecision={vi.fn()} onCancelDecision={vi.fn()} onDecide={vi.fn()} onToggleChecklist={vi.fn()} onComment={vi.fn()} reworkCount={0} maxReworkCycles={2} onOpenSupervisor={vi.fn()} onRefreshSupervisor={vi.fn()} />)
  expect(screen.getByText('目标分支')).toBeTruthy()
  expect(screen.getByText('feature/中文')).toBeTruthy()
})

it('KB-017：切换项目清除选择，等待新信息时不可保存，迟到响应不能覆盖当前项目', async () => {
  let resolveSecond!: (value: GitBranches) => void
  const pending = new Promise<GitBranches>((resolve) => { resolveSecond = resolve })
  request.mockImplementation((path) => path.includes('/design/') ? pending : Promise.resolve(ready))
  const user = userEvent.setup()
  const onSave = vi.fn()
  render(<TaskForm {...formProps} onSave={onSave} />)
  await user.type(screen.getByPlaceholderText(/一句话说清要做什么/), '项目切换')
  await user.selectOptions(await screen.findByRole('combobox', { name: '目标分支' }), 'feature/中文')
  await user.selectOptions(screen.getByRole('combobox', { name: /所属项目/ }), 'design')
  expect(screen.queryByRole('combobox', { name: '目标分支' })).toBeNull()
  await user.click(screen.getByRole('button', { name: /创建任务/ }))
  expect(onSave).not.toHaveBeenCalled()
  expect(screen.getByRole('alert').textContent).toMatch(/正在读取分支信息/)
  await user.selectOptions(screen.getByRole('combobox', { name: /所属项目/ }), 'kanban')
  expect((await screen.findByRole('combobox', { name: '目标分支' }) as HTMLSelectElement).value).toBe('main')
  await act(async () => { resolveSecond({ state: 'ready', currentBranch: 'second', branches: ['second'] }); await pending })
  expect((screen.getByRole('combobox', { name: '目标分支' }) as HTMLSelectElement).value).toBe('main')
  await user.selectOptions(screen.getByRole('combobox', { name: /所属项目/ }), 'design')
  expect((await screen.findByRole('combobox', { name: '目标分支' }) as HTMLSelectElement).value).toBe('second')
  await user.click(screen.getByRole('button', { name: /创建任务/ }))
  expect(onSave.mock.calls[0][0]).toMatchObject({ projectId: 'design', targetBranch: 'second' })
})

it('KB-017：切换非 Git 项目清除分支绑定并保留原创建流程', async () => {
  request.mockImplementation((path) => Promise.resolve(path.includes('/design/') ? { state: 'non_git', currentBranch: null, branches: [] } : ready))
  const user = userEvent.setup()
  const onSave = vi.fn()
  render(<TaskForm {...formProps} onSave={onSave} />)
  await screen.findByRole('combobox', { name: '目标分支' })
  await user.type(screen.getByPlaceholderText(/一句话说清要做什么/), '非 Git 任务')
  await user.selectOptions(screen.getByRole('combobox', { name: /所属项目/ }), 'design')
  await screen.findByText('非 Git 项目，无需选择分支。')
  await user.click(screen.getByRole('button', { name: /创建任务/ }))
  expect(onSave.mock.calls[0][0].targetBranch).toBeUndefined()
  expect(onSave.mock.calls[0][0].projectId).toBe('design')
})

it('KB-017：旧任务默认值不能代替明确人工确认', async () => {
  request.mockResolvedValue(ready)
  const user = userEvent.setup()
  const onSave = vi.fn()
  render(<TaskForm {...formProps} task={{ ...demo.tasks[0], status: 'todo' }} onSave={onSave} />)
  await screen.findByRole('combobox', { name: '目标分支' })
  await user.click(screen.getByRole('button', { name: /保存修改/ }))
  expect(onSave).not.toHaveBeenCalled()
  expect(screen.getByRole('alert').textContent).toMatch(/明确确认旧任务/)
  await user.click(screen.getByRole('checkbox', { name: /我已确认将旧任务绑定/ }))
  await user.selectOptions(screen.getByRole('combobox', { name: '目标分支' }), 'feature/中文')
  expect((screen.getByRole('checkbox', { name: /我已确认将旧任务绑定/ }) as HTMLInputElement).checked).toBe(false)
  await user.click(screen.getByRole('checkbox', { name: /我已确认将旧任务绑定/ }))
  await user.click(screen.getByRole('button', { name: /保存修改/ }))
  expect(onSave.mock.calls[0][0].targetBranch).toBe('feature/中文')
})

it('KB-017：已执行任务分支锁定，分支消失仍保留原绑定并明确提示', async () => {
  request.mockResolvedValue({ ...ready, branches: ['main'] })
  const user = userEvent.setup()
  const onSave = vi.fn()
  const task = { ...demo.tasks[0], status: 'todo' as const, projectSnapshot: projects[0], targetBranch: 'deleted' }
  render(<TaskForm {...formProps} task={task} onSave={onSave} />)
  const select = await screen.findByRole('combobox', { name: '目标分支' }) as HTMLSelectElement
  expect(select.disabled).toBe(true)
  expect(select.value).toBe('deleted')
  expect(screen.getByRole('alert').textContent).toMatch(/不存在或已删除/)
  await user.click(screen.getByRole('button', { name: /保存修改/ }))
  expect(onSave.mock.calls[0][0].targetBranch).toBe('deleted')
})

it('KB-017：刷新发现待办任务的分支已删除时不静默改绑，需人工重选', async () => {
  request.mockResolvedValueOnce(ready).mockResolvedValue({ ...ready, branches: ['main'] })
  const user = userEvent.setup()
  const onSave = vi.fn()
  const task = { ...demo.tasks[0], status: 'todo' as const, targetBranch: 'feature/中文' }
  render(<TaskForm {...formProps} task={task} onSave={onSave} />)
  expect((await screen.findByRole('combobox', { name: '目标分支' }) as HTMLSelectElement).value).toBe('feature/中文')
  await user.click(screen.getByRole('button', { name: '刷新分支' }))
  await screen.findByText(/目标分支不存在或已删除/)
  expect((screen.getByRole('combobox', { name: '目标分支' }) as HTMLSelectElement).value).toBe('feature/中文')
  await user.click(screen.getByRole('button', { name: /保存修改/ }))
  expect(onSave).not.toHaveBeenCalled()
  await user.selectOptions(screen.getByRole('combobox', { name: '目标分支' }), 'main')
  await user.click(screen.getByRole('button', { name: /保存修改/ }))
  expect(onSave.mock.calls[0][0].targetBranch).toBe('main')
})

it.each([
  { info: { state: 'unborn', currentBranch: 'main', branches: [] }, text: /当前分支尚无提交/ },
  { info: { state: 'detached', currentBranch: null, branches: ['main'] }, text: /当前处于分离 HEAD/ },
] as const)('KB-017：$info.state 状态有明确提示且不会伪造默认分支', async ({ info, text }) => {
  request.mockResolvedValue(info)
  const user = userEvent.setup()
  const onSave = vi.fn()
  render(<TaskForm {...formProps} onSave={onSave} />)
  const select = await screen.findByRole('combobox', { name: '目标分支' }) as HTMLSelectElement
  expect(select.value).toBe('')
  expect(screen.getByText(text)).toBeTruthy()
  await user.type(screen.getByPlaceholderText(/一句话说清要做什么/), '先保存需求')
  await user.click(screen.getByRole('button', { name: /创建任务/ }))
  expect(onSave.mock.calls[0][0].targetBranch).toBeUndefined()
})

it('KB-017：读取失败阻止保存，人工刷新成功后才默认当前分支', async () => {
  request.mockRejectedValueOnce(new Error('无法读取 Git 仓库，请检查权限。')).mockResolvedValue(ready)
  const user = userEvent.setup()
  const onSave = vi.fn()
  render(<TaskForm {...formProps} onSave={onSave} />)
  await screen.findByRole('alert')
  await user.type(screen.getByPlaceholderText(/一句话说清要做什么/), '读取失败保护')
  await user.click(screen.getByRole('button', { name: /创建任务/ }))
  expect(onSave).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: '刷新分支' }))
  await waitFor(() => expect((screen.getByRole('combobox', { name: '目标分支' }) as HTMLSelectElement).value).toBe('main'))
  await user.click(screen.getByRole('button', { name: /创建任务/ }))
  expect(onSave.mock.calls[0][0].targetBranch).toBe('main')
})
