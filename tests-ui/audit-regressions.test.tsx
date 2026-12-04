import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ErrorBoundary } from '../src/components/ErrorBoundary'
import { TaskDetail } from '../src/components/TaskDetail'
import { SavingContext } from '../src/components/ui'
import { CodexPanel } from '../src/CodexPanel'
import { ReviewPanel } from '../src/ReviewPanel'
import { useBoardWorkspace } from '../src/hooks/useBoardWorkspace'
import { forgetBrowserAuthentication } from '../src/api'
import { onServerEvent, setServerEventsEnabled } from '../src/sse'
import { createDemoBoard } from '../src/data'
import type { CodexRun } from '../src/codex-types'
import { clearUiPreferences } from '../src/ui-preferences'

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', '') }
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open') }
})

afterEach(() => {
  cleanup()
  clearUiPreferences()
  setServerEventsEnabled(false)
  forgetBrowserAuthentication()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const demo = createDemoBoard()
const task = { ...demo.tasks[0], status: 'todo' as const }
const project = { ...demo.projects[0], path: 'C:\\test-project' }
const run: CodexRun = {
  id: 'run-test', taskId: task.id, projectId: task.projectId, taskVersion: 1,
  title: task.title, cwd: project.path, createdAt: 1, updatedAt: 1, status: 'completed',
  requested: { model: 'default', permission: 'read-only', approval: 'never' },
  threadId: 'thread-test', prompt: '测试', output: '已完成', truncated: false, events: [], pendingApprovals: [],
}

function mockApi() {
  forgetBrowserAuthentication()
  localStorage.setItem('kanban-browser-key', 'a'.repeat(64))
  const fetcher = vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input)
    const value = path.includes('/session') ? { csrf: 'csrf-test' }
      : path.endsWith('/runs') ? { runs: [run] }
        : path.endsWith('/reviews') ? { reviews: [] }
          : path.includes('/models') ? { models: [{ id: 'default', name: '默认', isDefault: true }] }
            : path.endsWith('/board') ? { ...demo, revision: 1 }
              : path.endsWith('/queue') ? { coolingSlots: [], queuedRuns: [] }
                : path.endsWith('/supervisor') ? { busy: false, config: {}, messages: [], reviews: [], reworkCounts: {} }
                  : {}
    return new Response(JSON.stringify(value), { status: 200, headers: { 'Content-Type': 'application/json' } })
  })
  vi.stubGlobal('fetch', fetcher)
  return fetcher
}

function visibility(state: 'visible' | 'hidden') {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state)
  fireEvent(document, new Event('visibilitychange'))
}

it('新审查报告显示原因、影响、建议验证、限制与留存路径，旧报告仍可查看', async () => {
  mockApi()
  const reviews = [
    { id: 'new', status: 'completed', createdAt: 2, model: 'test', reportPath: 'E:\\kanban\\review_log\\报告.md', report: {
      verdict: 'changes_requested', summary: '发现越权问题', limitations: '仅静态审查，未运行测试。',
      findings: [{ severity: 'major', file: 'auth.ts', line: '10-12', issue: '权限缺失', reason: '空 token 未被拦截', impact: '未认证用户可访问', verification: '人工检查空 token 返回 401', suggestion: '增加检查' }],
    } },
    { id: 'old', status: 'completed', createdAt: 1, model: 'test', report: { verdict: 'pass', summary: '旧版审查结论', findings: [] } },
  ]
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => new Response(JSON.stringify(String(input).includes('/session') ? { csrf: 'csrf-test' } : { reviews }), { status: 200, headers: { 'Content-Type': 'application/json' } })))
  render(<ReviewPanel task={task} project={project} reworkCount={0} maxReworkCycles={2} onOpenSupervisor={vi.fn()} onRefreshSupervisor={vi.fn()} />)
  expect(await screen.findByText('原因：空 token 未被拦截')).toBeTruthy()
  expect(screen.getByText('影响：未认证用户可访问')).toBeTruthy()
  expect(screen.getByText('建议验证：人工检查空 token 返回 401')).toBeTruthy()
  expect(screen.getByText('P1 · 严重')).toBeTruthy()
  expect(screen.getByText(/审查限制：仅静态审查/)).toBeTruthy()
  expect(screen.getByText('E:\\kanban\\review_log\\报告.md')).toBeTruthy()
  fireEvent.change(screen.getByRole('combobox', { name: '选择历史审查记录' }), { target: { value: 'old' } })
  expect(await screen.findByText('旧版审查结论')).toBeTruthy()
})

it('审查排队显示等待状态并阻止重复送审', async () => {
  mockApi()
  const reviews = [{ id: 'queued-review', status: 'queued', createdAt: 1, model: 'test' }]
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => new Response(JSON.stringify(
    String(input).includes('/session') ? { csrf: 'csrf-test' } : { reviews },
  ), { status: 200, headers: { 'Content-Type': 'application/json' } })))
  render(<ReviewPanel task={task} project={project} reworkCount={0} maxReworkCycles={2} onOpenSupervisor={vi.fn()} onRefreshSupervisor={vi.fn()} />)
  expect(await screen.findByText('排队中，等待审查名额及 3 分钟间隔')).toBeTruthy()
  expect((screen.getByRole('button', { name: '排队等待审查' }) as HTMLButtonElement).disabled).toBe(true)
  expect(screen.queryByText('发现问题，需修改')).toBeNull()
})

it('保存期间详情顶栏不可编辑或移入垃圾箱，未访问执行页签不读取会话或模型', async () => {
  const fetcher = mockApi()
  const edit = vi.fn()
  const remove = vi.fn()
  render(<SavingContext.Provider value={true}><TaskDetail
    task={task} project={project} codexModels={[]} onModelsLoaded={vi.fn()}
    onClose={vi.fn()} onEdit={edit} onDelete={remove} onMove={vi.fn()} decision={null}
    onRequestDecision={vi.fn()} onCancelDecision={vi.fn()} onDecide={vi.fn()} onToggleChecklist={vi.fn()}
    onComment={vi.fn()} reworkCount={0} maxReworkCycles={2} onOpenSupervisor={vi.fn()} onRefreshSupervisor={vi.fn()}
  /></SavingContext.Provider>)
  await act(async () => {})
  expect(fetcher.mock.calls.some(([path]) => String(path).endsWith('/runs'))).toBe(false)
  const editButton = screen.getByRole('button', { name: '编辑' }) as HTMLButtonElement
  const trashButton = screen.getAllByRole('button', { name: '移入垃圾箱' })[0] as HTMLButtonElement
  expect(editButton.disabled).toBe(true)
  expect(trashButton.disabled).toBe(true)
  fireEvent.click(editButton)
  fireEvent.click(trashButton)
  expect(edit).not.toHaveBeenCalled()
  expect(remove).not.toHaveBeenCalled()
  expect(fetcher.mock.calls.some(([path]) => String(path).includes('/models'))).toBe(false)
})

it('复制线程 ID 只写剪贴板，不刷新执行记录或锁定面板', async () => {
  const user = userEvent.setup()
  const fetcher = mockApi()
  const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
  render(<CodexPanel task={task} project={project} initialModels={[{ id: 'default', name: '默认', isDefault: true }]} />)
  const button = await screen.findByRole('button', { name: '复制会话 ID' })
  const before = fetcher.mock.calls.length
  await user.click(button)
  expect(copy).toHaveBeenCalledWith('thread-test')
  expect(screen.getByRole('button', { name: '已复制' })).toBeTruthy()
  expect(fetcher.mock.calls).toHaveLength(before)
  expect((screen.getByRole('combobox', { name: '实际模型' }) as HTMLSelectElement).disabled).toBe(false)
})

it('图片自动附带提示在首次和续聊显示，预览列明图片输入', async () => {
  mockApi()
  const image = { id: 'image-test', name: '原型.png', size: 100, mimeType: 'image/png', createdAt: 1 }
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input)
    const value = path.includes('/session') ? { csrf: 'csrf-test' }
      : path.endsWith('/runs') ? { runs: [run] }
        : path.endsWith('/prompt-preview') ? { prompt: '任务图片：原型.png', includedComments: 0, includedAttachments: ['原型.png'], skippedAttachments: [], imageAttachments: [image] }
          : { models: [{ id: 'default', name: '默认', isDefault: true }] }
    return new Response(JSON.stringify(value), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }))
  render(<CodexPanel task={{ ...task, attachments: [image] }} project={project} initialModels={[{ id: 'default', name: '默认', isDefault: true }]} />)
  expect(await screen.findByText(/任务图片 1 张将自动附带/)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '预览发送给 Codex 的完整提示词' }))
  expect(await screen.findByText('其中图片：1 张（作为图片输入发送）')).toBeTruthy()
  expect(screen.getByText('任务图片：原型.png')).toBeTruthy()
  fireEvent.click(screen.getByRole('checkbox', { name: /继续当前选中的历史会话/ }))
  expect(screen.getByText(/任务图片 1 张将自动附带/)).toBeTruthy()
})

it('未选中的执行/审查页签保留摘要但不轮询，页面隐藏后暂停，返回时同步', async () => {
  vi.useFakeTimers()
  const fetcher = mockApi()
  const summary = vi.fn()
  const Panels = ({ active }: { active: boolean }) => <>
    <CodexPanel active={active} task={task} project={project} onStatusSummary={summary} initialModels={[{ id: 'default', name: '默认', isDefault: true }]} />
    <ReviewPanel active={active} task={task} project={project} reworkCount={0} maxReworkCycles={2} onOpenSupervisor={vi.fn()} onRefreshSupervisor={vi.fn()} />
  </>
  const view = render(<Panels active={false} />)
  await act(async () => { await vi.advanceTimersByTimeAsync(0) })
  expect(summary).toHaveBeenLastCalledWith({ count: 1, liveStatus: undefined, hasPendingApproval: false })
  const count = () => fetcher.mock.calls.filter(([path]) => /\/(runs|reviews)$/.test(String(path))).length
  const inactiveCount = count()
  await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })
  expect(count()).toBe(inactiveCount)
  view.rerender(<Panels active={true} />)
  await act(async () => { await vi.advanceTimersByTimeAsync(6_000) })
  expect(count()).toBeGreaterThan(inactiveCount)
  visibility('hidden')
  await act(async () => { await vi.advanceTimersByTimeAsync(0) })
  const hiddenCount = count()
  await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })
  expect(count()).toBe(hiddenCount)
  visibility('visible')
  await act(async () => { await vi.advanceTimersByTimeAsync(0) })
  expect(count()).toBeGreaterThan(hiddenCount)
})

it('看板、主管与队列后台轮询在页面隐藏时暂停并于返回后同步', async () => {
  vi.useFakeTimers()
  const fetcher = mockApi()
  function Workspace() {
    useBoardWorkspace({ browserSettingsOpen: false, supervisorOpen: false,
      onClearDetailAndForm: vi.fn(), onCloseFormAndSelectProject: vi.fn(), onOpenDecision: vi.fn(), onClearDecision: vi.fn() })
    return null
  }
  render(<Workspace />)
  await act(async () => { await vi.advanceTimersByTimeAsync(0) })
  expect(fetcher.mock.calls.some(([path]) => String(path).endsWith('/queue'))).toBe(true)
  visibility('hidden')
  await act(async () => { await vi.advanceTimersByTimeAsync(0) })
  const hiddenCount = fetcher.mock.calls.length
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
  expect(fetcher.mock.calls).toHaveLength(hiddenCount)
  visibility('visible')
  await act(async () => { await vi.advanceTimersByTimeAsync(0) })
  expect(fetcher.mock.calls.length).toBeGreaterThan(hiddenCount)
})

it('渲染异常显示可操作的恢复提示', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  function Broken(): never { throw new Error('模拟组件异常') }
  render(<ErrorBoundary><Broken /></ErrorBoundary>)
  expect(screen.getByRole('alert').textContent).toContain('页面显示遇到问题')
  expect(screen.getByRole('button', { name: '重新加载' })).toBeTruthy()
})

it('认证撤销废弃此前在途的板、模型和主管成功回包', async () => {
  const fetcher = mockApi()
  let finishBoard: ((value: Response) => void) | undefined
  let finishModels: ((value: Response) => void) | undefined
  let finishSupervisor: ((value: Response) => void) | undefined
  const original = fetcher.getMockImplementation()!
  fetcher.mockImplementation(async (input) => {
    const path = String(input)
    if (path.endsWith('/board')) return new Promise<Response>((done) => { finishBoard = done })
    if (path.includes('/models')) return new Promise<Response>((done) => { finishModels = done })
    if (path.endsWith('/supervisor')) return new Promise<Response>((done) => { finishSupervisor = done })
    return original(input)
  })
  const { result } = renderHook(() => useBoardWorkspace({ browserSettingsOpen: false, supervisorOpen: false,
    onClearDetailAndForm: vi.fn(), onCloseFormAndSelectProject: vi.fn(), onOpenDecision: vi.fn(), onClearDecision: vi.fn() }))
  await waitFor(() => expect(finishBoard).toBeTruthy())
  let models: Promise<void>, supervisor: Promise<void>
  act(() => { models = result.current.loadCodexModels(); supervisor = result.current.refreshSupervisor() })
  await waitFor(() => expect(finishModels && finishSupervisor).toBeTruthy())
  act(() => result.current.clearPrivateData())
  await act(async () => {
    finishBoard?.(new Response(JSON.stringify({ ...demo, revision: 1 })))
    finishModels?.(new Response(JSON.stringify({ models: [{ id: 'private', name: '私有模型', isDefault: true }] })))
    finishSupervisor?.(new Response(JSON.stringify({ private: true })))
    await Promise.all([models!, supervisor!])
  })
  expect(result.current.connected).toBe(false)
  expect(result.current.authenticationRevoked).toBe(true)
  expect(result.current.data.tasks).toEqual([])
  expect(result.current.codexModels).toEqual([])
  expect(result.current.supervisorState).toBeNull()
})

it('同任务详情接收新的执行定位，不必关闭重开', async () => {
  mockApi()
  const props = { task, project, codexModels: [], onModelsLoaded: vi.fn(), onClose: vi.fn(), onEdit: vi.fn(), onDelete: vi.fn(), onMove: vi.fn(), decision: null,
    onRequestDecision: vi.fn(), onCancelDecision: vi.fn(), onDecide: vi.fn(), onToggleChecklist: vi.fn(), onComment: vi.fn(), reworkCount: 0, maxReworkCycles: 2, onOpenSupervisor: vi.fn(), onRefreshSupervisor: vi.fn() }
  const view = render(<TaskDetail {...props} initialTab="overview" />)
  expect(screen.getByRole('tab', { name: /需求与验收/ }).getAttribute('aria-selected')).toBe('true')
  view.rerender(<TaskDetail {...props} initialTab="codex" />)
  await waitFor(() => expect(screen.getByRole('tab', { name: /Codex 执行/ }).getAttribute('aria-selected')).toBe('true'))
})

it('认证撤销后，迟到的写入成功回执不能恢复台账', async () => {
  const fetcher = mockApi()
  const original = fetcher.getMockImplementation() as typeof fetch
  let finish: ((value: Response) => void) | undefined
  fetcher.mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith('/comments')) return new Promise<Response>((done) => { finish = done })
    return original(input, init)
  }) as typeof fetch)
  const { result } = renderHook(() => useBoardWorkspace({ browserSettingsOpen: false, supervisorOpen: false,
    onClearDetailAndForm: vi.fn(), onCloseFormAndSelectProject: vi.fn(), onOpenDecision: vi.fn(), onClearDecision: vi.fn() }))
  await waitFor(() => expect(result.current.connected).toBe(true))
  let pending: Promise<boolean>
  act(() => { pending = result.current.addComment(demo.tasks[0].id, '在途评论') })
  await waitFor(() => expect(finish).toBeTruthy())
  act(() => result.current.clearPrivateData())
  await act(async () => { finish?.(new Response(JSON.stringify({ ...demo, revision: 2 }))); await pending! })
  expect(result.current.data.tasks).toEqual([])
  expect(result.current.authenticationRevoked).toBe(true)
  expect(await pending!).toBe(false)
})

it('SSE CLOSED 重建采用有上限的指数退避，ready 后重置等待', async () => {
  vi.useFakeTimers()
  const instances: FakeSource[] = []
  class FakeSource {
    static CLOSED = 2
    readyState = 1
    listeners: Record<string, (event: { data: string }) => void> = {}
    onerror: (() => void) | null = null
    constructor(_url: string) { instances.push(this) }
    addEventListener(type: string, fn: (event: { data: string }) => void) { this.listeners[type] = fn }
    close() { this.readyState = FakeSource.CLOSED }
  }
  vi.stubGlobal('EventSource', FakeSource)
  const status = vi.fn()
  const unsubscribe = onServerEvent('status', status)
  try {
    setServerEventsEnabled(true)
    for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) {
      const source = instances[instances.length - 1]
      source.readyState = FakeSource.CLOSED
      source.onerror?.()
      const count = instances.length
      await vi.advanceTimersByTimeAsync(delay - 1)
      expect(instances).toHaveLength(count)
      await vi.advanceTimersByTimeAsync(1)
      expect(instances).toHaveLength(count + 1)
    }
    instances[instances.length - 1].listeners.ready({ data: '{"revision":1}' })
    expect(status).toHaveBeenLastCalledWith({ live: true })
    const source = instances[instances.length - 1]
    source.readyState = FakeSource.CLOSED
    source.onerror?.()
    const count = instances.length
    await vi.advanceTimersByTimeAsync(1_000)
    expect(instances).toHaveLength(count + 1)
  } finally { unsubscribe() }
})
