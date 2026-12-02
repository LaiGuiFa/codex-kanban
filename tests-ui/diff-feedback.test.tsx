import type { ComponentProps } from 'react'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { GitDiff } from '../src/GitDiff'
import { TaskDetail } from '../src/components/TaskDetail'
import { TaskDiscussion } from '../src/components/TaskDiscussion'
import { createDemoBoard, type Task } from '../src/data'
import { forgetBrowserAuthentication } from '../src/api'
import { clearUiPreferences, loadUiPreferences, sanitizeUiPreferences } from '../src/ui-preferences'
import { setServerEventsEnabled } from '../src/sse'

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', '') }
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open') }
})
afterEach(() => { cleanup(); clearUiPreferences(); forgetBrowserAuthentication(); setServerEventsEnabled(false); vi.restoreAllMocks(); vi.unstubAllGlobals() })
const demo = createDemoBoard()
const task = { ...demo.tasks[0], status: 'todo' as const }
const project = { ...demo.projects[0], path: 'E:\\test-only' }
const patch = { text: 'diff --git a/中文 名.txt b/中文 名.txt\n--- a/中文 名.txt\n+++ b/中文 名.txt\n@@ -10,2 +20,2 @@\n-old\n+new\n context', truncated: false, binary: false, version: 'sha-a' }

function api() {
  let current = { ...patch }
  const fetcher = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    const data = url.endsWith('/session') ? { csrf: 'test' } : url.includes('/git?') ? url.includes('&path=') ? current : { root: project.path, branch: 'main', head: '123', files: [{ path: '中文 名.txt', index: 'M', worktree: 'M', untracked: false }], truncated: false }
      : url.endsWith('/codex/runs') ? { runs: [{ id: 'run', taskId: task.id, status: 'completed', threadId: 'thread', requested: { model: 'default', permission: 'read-only', approval: 'never' }, createdAt: 1, updatedAt: 1, output: '', events: [], pendingApprovals: [] }] } : url.endsWith('/reviews') ? { reviews: [] } : { models: [] }
    return new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } })
  })
  vi.stubGlobal('fetch', fetcher)
  return { fetcher, change: (value: Partial<typeof patch>) => { current = { ...current, ...value } } }
}
function detail(onComment = vi.fn(async () => true), onClose = vi.fn(), overrides: Partial<ComponentProps<typeof TaskDetail>> = {}) {
  const props: ComponentProps<typeof TaskDetail> = { task, project, codexModels: [], onModelsLoaded: vi.fn(), onClose, onEdit: vi.fn(), onMove: vi.fn(), onDelete: vi.fn(), decision: null, onRequestDecision: vi.fn(), onCancelDecision: vi.fn(), onDecide: vi.fn(), onToggleChecklist: vi.fn(), onComment, reworkCount: 0, maxReworkCycles: 2, onOpenSupervisor: vi.fn(), onRefreshSupervisor: vi.fn(), ...overrides }
  const view = render(<TaskDetail {...props} />)
  return { ...view, rerenderDetail: (changes: Partial<typeof props>) => view.rerender(<TaskDetail {...props} {...changes} />) }
}
async function addOpinion() {
  fireEvent.click(screen.getByRole('button', { name: '查看项目 Git diff' }))
  fireEvent.click(await screen.findByRole('button', { name: /中文 名.txt/ }))
  fireEvent.click(await screen.findByRole('button', { name: '评论新侧第 20 行' }))
  fireEvent.change(screen.getByRole('textbox', { name: '意见 1' }), { target: { value: '修正该分支' } })
}

it('Diff gutter 使用真实行号和旧/新侧；二进制与截断内容不能建立意见', async () => {
  const { change } = api()
  const add = vi.fn()
  render(<GitDiff project={project} taskId={task.id} onAddFeedback={add} />)
  fireEvent.click(await screen.findByRole('button', { name: /中文 名.txt/ }))
  fireEvent.click(await screen.findByRole('button', { name: '评论旧侧第 10 行' }))
  expect(add.mock.calls[0][0]).toMatchObject({ taskId: task.id, path: '中文 名.txt', mode: 'unstaged', side: 'old', line: 10, version: 'sha-a', state: 'current' })
  expect(add.mock.calls[0][0].context).toContain('-old')
  change({ truncated: true })
  fireEvent.click(screen.getByRole('button', { name: /刷新差异/ }))
  fireEvent.click(await screen.findByRole('button', { name: /中文 名.txt/ }))
  await waitFor(() => expect((screen.getByRole('button', { name: '评论新侧第 20 行' }) as HTMLButtonElement).disabled).toBe(true))
})

it('双栏比例可键盘调节并记忆，窄屏回退及恢复默认保留意见与评论草稿，执行面板不重复挂载', async () => {
  const { fetcher } = api()
  vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(1440)
  detail()
  await addOpinion()
  fireEvent.click(screen.getAllByLabelText('关闭弹窗').at(-1)!)
  fireEvent.click(screen.getByRole('tab', { name: /评论与动态/ }))
  fireEvent.change(screen.getByPlaceholderText('追加需求、记录进展，或留下交接说明…'), { target: { value: '还未提交的评论' } })
  fireEvent.click(screen.getByRole('tab', { name: /Codex 执行/ }))
  fireEvent.click(await screen.findByRole('checkbox', { name: /继续当前选中的历史会话/ }))
  const continuation = await screen.findByRole('textbox', { name: '补充消息' })
  fireEvent.change(continuation, { target: { value: '续聊输入保留' } })
  const beforeRuns = fetcher.mock.calls.filter(([input]) => String(input).endsWith('/codex/runs')).length
  fireEvent.click(screen.getByRole('button', { name: '双栏对照' }))
  const separator = screen.getByRole('separator', { name: '调整执行与差异宽度' })
  fireEvent.keyDown(separator, { key: 'End' })
  expect(separator.getAttribute('aria-valuenow')).toBe('65')
  fireEvent.keyDown(separator, { key: 'ArrowRight' })
  expect(loadUiPreferences().detailRatio).toBe(65)
  fireEvent.keyDown(separator, { key: 'Home' })
  expect(loadUiPreferences().detailRatio).toBe(35)
  expect(screen.getAllByRole('textbox', { name: '补充消息' })).toHaveLength(1)
  expect(continuation).toBe(screen.getByRole('textbox', { name: '补充消息' }))
  vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(800)
  fireEvent.resize(window)
  expect(screen.queryByRole('separator')).toBeNull()
  expect((screen.getByRole('textbox', { name: '意见 1' }) as HTMLTextAreaElement).value).toBe('修正该分支')
  expect((continuation as HTMLTextAreaElement).value).toBe('续聊输入保留')
  fireEvent.click(screen.getByRole('button', { name: '恢复默认布局' }))
  expect(loadUiPreferences()).toMatchObject({ detailSplit: false, detailRatio: 55 })
  fireEvent.click(screen.getByRole('tab', { name: /评论与动态/ }))
  expect((screen.getByPlaceholderText('追加需求、记录进展，或留下交接说明…') as HTMLTextAreaElement).value).toBe('还未提交的评论')
  expect(fetcher.mock.calls.filter(([input]) => String(input).endsWith('/codex/runs'))).toHaveLength(beforeRuns)
  expect(sanitizeUiPreferences({ detailSplit: 'yes', detailRatio: Infinity })).toMatchObject({ detailSplit: false, detailRatio: 55 })
})

it('首次打开概览使用已有轻量摘要展示待审批与待补依据，不读取完整会话或报告', async () => {
  const { fetcher } = api()
  const view = detail(undefined, undefined, { executionOverview: { taskId: task.id, runId: 'pending', status: 'waiting_approval', pendingApprovalCount: 1, updatedAt: 1 }, reviewOverview: { count: 1, running: false, latestVerdict: 'needs_evidence' } })
  expect(screen.getByRole('tab', { name: /Codex 执行.*待审批/ })).toBeTruthy()
  expect(screen.getByRole('tab', { name: /代码审查.*待补依据/ })).toBeTruthy()
  expect(screen.getByRole('button', { name: '有待审批事项，前往执行页签人工处理' })).toBeTruthy()
  expect(fetcher.mock.calls.some(([path]) => /\/(runs|reviews)$/.test(String(path)))).toBe(false)
  view.rerenderDetail({ executionOverview: { taskId: task.id, runId: 'ended', status: 'completed', pendingApprovalCount: 0, updatedAt: 2 } })
  expect(screen.getByRole('tab', { name: /Codex 执行.*有记录/ })).toBeTruthy()
})

it('关闭内层 Diff 保留外层草稿；取消关闭详情保留输入，保存失败可重试且不自动执行', async () => {
  const { fetcher } = api()
  const comment = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  const close = vi.fn()
  detail(comment, close)
  await addOpinion()
  fireEvent.click(screen.getAllByLabelText('关闭弹窗').at(-1)!)
  expect((screen.getByRole('textbox', { name: '意见 1' }) as HTMLTextAreaElement).value).toBe('修正该分支')
  vi.spyOn(window, 'confirm').mockReturnValue(false)
  fireEvent(screen.getByRole('dialog'), new Event('cancel', { bubbles: false, cancelable: true }))
  expect(close).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: '保存为任务评论' }))
  expect(await screen.findByText(/保存评论未成功/)).toBeTruthy()
  expect(screen.getByRole('textbox', { name: '意见 1' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '保存为任务评论' }))
  await waitFor(() => expect(screen.queryByRole('textbox', { name: '意见 1' })).toBeNull())
  expect(comment.mock.calls[1][0]).toContain('新侧:20')
  expect(fetcher.mock.calls.every((call) => !String(call[0]).includes('/start'))).toBe(true)
})

it('文件版本变化或消失时阻止旧意见导出，保留原上下文和意见', async () => {
  const { change } = api()
  const comment = vi.fn()
  detail(comment)
  await addOpinion()
  change({ version: 'sha-b', text: patch.text.replace('+new', '+changed') })
  fireEvent.click(screen.getByRole('button', { name: '保存为任务评论' }))
  expect(await screen.findByText(/有过期或未核对的意见/)).toBeTruthy()
  expect(comment).not.toHaveBeenCalled()
  expect(screen.getByText(/意见已过期/)).toBeTruthy()
  expect((screen.getByRole('textbox', { name: '意见 1' }) as HTMLTextAreaElement).value).toBe('修正该分支')
  expect(screen.getAllByText(/\+new/).length).toBeGreaterThan(0)
})

it('填入续聊追加到草稿，只使用现有人工发送入口，不发启动请求', async () => {
  const { fetcher } = api()
  detail()
  await addOpinion()
  fireEvent.click(screen.getByRole('button', { name: '填入续聊草稿' }))
  const input = await screen.findByRole('textbox', { name: '补充消息' })
  expect((input as HTMLTextAreaElement).value).toContain('人工意见：修正该分支')
  expect(screen.getByRole('button', { name: '发送并继续会话' })).toBeTruthy()
  expect(fetcher.mock.calls.every((call) => !String(call[0]).includes('/start'))).toBe(true)
  expect(screen.getByRole('textbox', { name: '意见 1' })).toBeTruthy()
})

it('执行报告清楚显示自述、未运行、未知与过期，不把通过声明当实际验证', () => {
  const reportTask: Task = { ...task, activity: [{ id: 'report-1', kind: 'report', text: '报告', createdAt: 1, source: { kind: 'agent', id: 'a', label: '测试' }, report: { summary: '处理完成', changedFiles: ['中文 名.txt'], verification: [{ command: 'npm test', result: 'passed', details: '模型声称通过' }, { command: 'manual', result: 'not_run', details: '' }], remainingIssues: [] } }, { id: 'edit', kind: 'updated', text: '人工更改', createdAt: 2 }] }
  render(<TaskDiscussion task={reportTask} onComment={vi.fn()} />)
  expect(screen.getByText('Agent 测试 自述')).toBeTruthy()
  expect(screen.getByText(/报告称通过（未独立验证）/)).toBeTruthy()
  expect(screen.getByText(/报告后任务已变化/)).toBeTruthy()
  expect(screen.getByText(/未运行/)).toBeTruthy()
  expect(screen.getByText(/这不证明没有问题/)).toBeTruthy()
})

it('主管侧栏入口也尊重未保存反馈确认，取消后保留草稿', async () => {
  api()
  const supervisor = vi.fn()
  detail(undefined, undefined, { onOpenSupervisor: supervisor })
  await addOpinion()
  fireEvent.click(screen.getAllByLabelText('关闭弹窗').at(-1)!)
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
  fireEvent.click(screen.getByRole('button', { name: '请主管分析 / 优化' }))
  expect(confirm).toHaveBeenCalledOnce()
  expect(supervisor).not.toHaveBeenCalled()
  expect((screen.getByRole('textbox', { name: '意见 1' }) as HTMLTextAreaElement).value).toBe('修正该分支')
})

it('导出核验期间项目或目录变化，旧响应不能保存到新范围', async () => {
  const { fetcher } = api()
  const comment = vi.fn(async () => true)
  const view = detail(comment)
  await addOpinion()
  const original = fetcher.getMockImplementation()!
  let resolve!: (response: Response) => void
  const delayed = new Promise<Response>((done) => { resolve = done })
  fetcher.mockImplementation(async (input) => String(input).includes('&path=') ? delayed : original(input))
  fireEvent.click(screen.getByRole('button', { name: '保存为任务评论' }))
  await waitFor(() => expect((screen.getByRole('button', { name: '保存为任务评论' }) as HTMLButtonElement).disabled).toBe(true))
  view.rerenderDetail({ task: { ...task, projectId: 'project-b' }, project: { ...project, id: 'project-b', path: 'E:\\different-project' } })
  resolve(new Response(JSON.stringify(patch), { status: 200, headers: { 'Content-Type': 'application/json' } }))
  expect(await screen.findByText(/有过期或未核对的意见/)).toBeTruthy()
  expect(comment).not.toHaveBeenCalled()
  expect((screen.getByRole('textbox', { name: '意见 1' }) as HTMLTextAreaElement).value).toBe('修正该分支')
})
