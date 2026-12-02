import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/App'
import { CodexPanel } from '../src/CodexPanel'
import { SupervisorDrawer } from '../src/SupervisorDrawer'
import { TaskDiscussion } from '../src/components/TaskDiscussion'
import { TaskForm } from '../src/components/TaskForm'
import { TrashView } from '../src/components/TrashView'
import { forgetBrowserAuthentication } from '../src/api'
import { createDemoBoard, type BoardData, type TrashedTask } from '../src/data'
import type { CodexModel, CodexRun } from '../src/codex-types'
import { setServerEventsEnabled } from '../src/sse'
import type { SupervisorState } from '../src/supervisor-types'
import {
  clearUiPreferences,
  loadUiPreferences,
  sanitizeUiPreferences,
  saveUiPreferences,
  UI_PREFERENCES_STORAGE_KEY,
} from '../src/ui-preferences'
import { APP_VERSION } from '../src/version'

beforeAll(() => {
  if (!HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = function showModal() {
      this.setAttribute('open', '')
    }
  }
  if (!HTMLDialogElement.prototype.close) {
    HTMLDialogElement.prototype.close = function close() {
      this.removeAttribute('open')
    }
  }
  if (!HTMLElement.prototype.scrollTo) {
    HTMLElement.prototype.scrollTo = () => {}
  }
})

afterEach(() => {
  cleanup()
  window.history.replaceState(null, '', '/')
  clearUiPreferences()
  setServerEventsEnabled(false)
  forgetBrowserAuthentication()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const FULL_MODELS: CodexModel[] = [
  {
    id: 'gpt-5',
    name: 'GPT-5',
    isDefault: true,
    supportedReasoningEfforts: [
      { reasoningEffort: 'low', description: 'low' },
      { reasoningEffort: 'medium', description: 'medium' },
      { reasoningEffort: 'high', description: 'high' },
    ],
  },
  {
    id: 'gpt-5.4',
    name: 'GPT-5.4',
    isDefault: false,
    supportedReasoningEfforts: [
      { reasoningEffort: 'medium', description: 'medium' },
      { reasoningEffort: 'high', description: 'high' },
      { reasoningEffort: 'xhigh', description: 'xhigh' },
    ],
  },
]

const SUPERVISOR_STATE: SupervisorState = {
  config: {
    enabled: true,
    model: 'default',
    reviewerModel: 'default',
    autoReviewOnInReview: false,
    maxReworkCycles: 2,
    promptShortcuts: [],
  },
  busy: false,
  unreadCount: 0,
  messages: [],
  reviews: [],
  reworkCounts: {},
}

function stubAppBackend(opts: {
  board: BoardData
  models?: CodexModel[]
  runs?: CodexRun[]
  onChat?: (body: Record<string, unknown>) => void
  onStartCodex?: (body: Record<string, unknown>) => void
}) {
  forgetBrowserAuthentication()
  localStorage.setItem('kanban-browser-key', 'd'.repeat(64))
  const models = opts.models ?? FULL_MODELS
  const runs = opts.runs ?? []
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    if (url.includes('/api/session')) {
      return new Response(JSON.stringify({ csrf: 'prefs-csrf' }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (url.includes('/api/board')) {
      return new Response(JSON.stringify(opts.board), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (url.includes('/codex/models')) {
      return new Response(JSON.stringify({ models }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (url.includes('/api/codex/queue')) {
      return new Response(JSON.stringify({ maxConcurrent: 3, cooldownMs: 300_000, inProgressCount: 0, activeRunCount: 0, coolingSlots: [], queuedRuns: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (url.includes('/api/supervisor/chat') && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      opts.onChat?.(body)
      return new Response(JSON.stringify(SUPERVISOR_STATE), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (url.includes('/api/supervisor')) {
      return new Response(JSON.stringify(SUPERVISOR_STATE), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (url.includes('/codex/runs') && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      opts.onStartCodex?.(body)
      return new Response(JSON.stringify({
        id: body.operationId ?? 'run-new',
        taskId: opts.board.tasks[0]?.id ?? 'KB-001',
        projectId: opts.board.projects[0]?.id ?? 'kanban',
        taskVersion: 1,
        title: 'test',
        cwd: 'C:\\repo',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        status: 'running',
        requested: {
          model: body.model ?? 'default',
          permission: body.permission ?? 'read-only',
          approval: body.approval ?? 'never',
          ...(body.reasoningEffort ? { reasoningEffort: body.reasoningEffort } : {}),
        },
        prompt: '',
        output: '',
        truncated: false,
        events: [],
        pendingApprovals: [],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (url.includes('/codex/runs')) {
      return new Response(JSON.stringify({ runs }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (url.includes('/reviews')) {
      return new Response(JSON.stringify({ reviews: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (url.includes('/api/uploads/orphans')) {
      return new Response(JSON.stringify({ totalOrphans: 0, eligibleCount: 0, eligibleBytes: 0, protectedCount: 0, graceHours: 24 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })
  })
  vi.stubGlobal('fetch', fetcher)
  return fetcher
}

describe('版本号与本地偏好校验基础能力', () => {
  it('校验并清洗损坏或异常的本地偏好数据', () => {
    localStorage.setItem(UI_PREFERENCES_STORAGE_KEY, '{broken json')
    expect(loadUiPreferences().section).toBe('tasks')

    const sanitized = sanitizeUiPreferences({
      section: 'unknown',
      projectId: '__proto__',
      view: 'grid',
      urgency: 'critical',
      sort: 'random',
      detailTab: 'hacked',
      discussionFilter: 'invalid',
      gitDiffMode: 'bogus',
      supervisorProjectId: 'constructor',
      codexConfig: {
        model: 'coding',
        reasoningEffort: 'bad\u0000effort',
        permission: 'sudo',
        approval: 'always',
        includeComments: 'yes',
        includeTextAttachments: true,
        fullAccessConfirmed: true,
      },
      taskFormModelId: 'reasoning',
    })

    expect(sanitized.section).toBe('tasks')
    expect(sanitized.projectId).toBe('all')
    expect(sanitized.view).toBe('board')
    expect(sanitized.urgency).toBe('all')
    expect(sanitized.sort).toBe('created')
    expect(sanitized.detailTab).toBe('overview')
    expect(sanitized.discussionFilter).toBe('all')
    expect(sanitized.gitDiffMode).toBe('unstaged')
    expect(sanitized.supervisorProjectId).toBe('')
    expect(sanitized.codexConfig).toEqual({
      model: 'default',
      reasoningEffort: '',
      permission: 'read-only',
      approval: 'never',
      includeComments: false,
      includeTextAttachments: true,
    })
    expect(sanitized.taskFormModelId).toBeUndefined()
  })

  it('左下角侧边栏展示版本号 v1.0.1', async () => {
    const board = { ...createDemoBoard(), revision: 1 }
    stubAppBackend({ board })

    render(<App />)
    const versionNode = await screen.findByLabelText(`版本号 v${APP_VERSION}`)
    expect(APP_VERSION).toBe('1.0.1')
    expect(versionNode.textContent).toContain('v1.0.1')
  })
})

describe('页面菜单、筛选项与打开状态自动记忆（含动态失效校验）', () => {
  it('任务链接优先于旧筛选，加载后定位、复制、刷新与前后退保留页签且不增加历史循环', async () => {
    const user = userEvent.setup()
    const board = { ...createDemoBoard(), revision: 1 }
    const target = board.tasks[0]
    saveUiPreferences({ projectId: 'other', query: '不匹配的筛选', detailId: board.tasks[1].id })
    window.history.replaceState(null, '', `/?task=${target.id}&tab=discussion&key=private`)
    stubAppBackend({ board })
    const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
    const first = render(<App />)
    await waitFor(() => expect(screen.getByRole('tab', { name: /评论与动态/ }).getAttribute('aria-selected')).toBe('true'))
    await waitFor(() => expect((screen.getByLabelText('筛选项目') as HTMLSelectElement).value).toBe(target.projectId))
    await user.click(screen.getByRole('button', { name: '复制任务链接' }))
    expect(copy).toHaveBeenCalledWith(`${window.location.origin}/?project=${target.projectId}&task=${target.id}&tab=discussion`)
    expect(window.location.search).not.toContain('private')
    first.unmount()
    render(<App />)
    await waitFor(() => expect(screen.getByRole('tab', { name: /评论与动态/ }).getAttribute('aria-selected')).toBe('true'))
    await user.click(screen.getByRole('tab', { name: /需求与验收/ }))
    await waitFor(() => expect(window.location.search).toContain('tab=overview'))
    const historySize = window.history.length
    await actHistory('back')
    await waitFor(() => expect(screen.getByRole('tab', { name: /评论与动态/ }).getAttribute('aria-selected')).toBe('true'))
    expect(window.history.length).toBe(historySize)
    await actHistory('forward')
    await waitFor(() => expect(screen.getByRole('tab', { name: /需求与验收/ }).getAttribute('aria-selected')).toBe('true'))
    expect(window.history.length).toBe(historySize)
  })

  it('链接等待认证及台账加载，垃圾箱和删除任务不给旧详情兜底', async () => {
    const board = { ...createDemoBoard(), revision: 1 }
    const target = board.tasks[0]
    window.history.replaceState(null, '', `/?task=${target.id}&tab=codex`)
    const fetcher = stubAppBackend({ board })
    const original = fetcher.getMockImplementation()!
    let release!: (value: Response) => void
    fetcher.mockImplementation((input, init) => String(input).includes('/api/board') ? new Promise<Response>((resolve) => { release = resolve }) : original(input, init))
    render(<App />)
    await waitFor(() => expect(release).toBeTypeOf('function'))
    expect(screen.queryByRole('tab')).toBeNull()
    expect(fetcher.mock.calls.some(([input]) => String(input).includes('/codex/runs'))).toBe(false)
    release(new Response(JSON.stringify({ ...board, tasks: board.tasks.slice(1), trashedTasks: [{ ...target, trashedAt: 1 }] }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    await screen.findByText('该任务位于垃圾箱，请还原后再打开。')
    expect(screen.queryByRole('tab')).toBeNull()
    window.history.pushState(null, '', '/?task=KB-deleted&tab=review')
    fireEvent.popState(window)
    await screen.findByText('该任务已删除或当前台账不可用。')
    expect(screen.queryByRole('tab')).toBeNull()
  })

  it('同任务的历史页签定位保留正在填写的验收意见', async () => {
    const board = { ...createDemoBoard(), revision: 1 }
    board.tasks[0] = { ...board.tasks[0], status: 'in_acceptance' }
    window.history.replaceState(null, '', `/?task=${board.tasks[0].id}&tab=overview`)
    stubAppBackend({ board })
    render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: '验收通过', exact: true }))
    const input = await screen.findByPlaceholderText('补充检查范围、验证结果或交付说明…')
    fireEvent.change(input, { target: { value: '尚未提交的人工验收依据' } })
    window.history.pushState(null, '', `/?task=${board.tasks[0].id}&tab=discussion`)
    fireEvent.popState(window)
    await waitFor(() => expect(screen.getByRole('tab', { name: /评论与动态/ }).getAttribute('aria-selected')).toBe('true'))
    expect(screen.getByPlaceholderText('补充检查范围、验证结果或交付说明…')).toBe(input)
    expect((input as HTMLTextAreaElement).value).toBe('尚未提交的人工验收依据')
  })

  it('延迟定位落地前重新检查断连期间新增的反馈，取消后保留任务、草稿和当前链接', async () => {
    const board = { ...createDemoBoard(), revision: 1 }
    board.projects = board.projects.map((project) => ({ ...project, path: 'E:\\test-only' }))
    const target = board.tasks[0]
    window.history.replaceState(null, '', `/?task=${target.id}&tab=overview`)
    const fetcher = stubAppBackend({ board })
    const original = fetcher.getMockImplementation()!
    let offline = false
    fetcher.mockImplementation(async (input, init) => {
      const url = String(input)
      if (offline && url.includes('/api/board')) throw new Error('模拟断连')
      if (url.includes('/git?')) return new Response(JSON.stringify(url.includes('&path=')
        ? { text: '@@ -1 +1 @@\n-old\n+new', version: 'sha', binary: false, truncated: false }
        : { branch: 'main', root: 'E:\\test-only', files: [{ path: 'a.ts', index: ' ', worktree: 'M', untracked: false }], truncated: false }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      return original(input, init)
    })
    render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: '查看项目 Git diff' }))
    fireEvent.click(await screen.findByRole('button', { name: /a.ts/ }))
    await screen.findByRole('button', { name: '评论新侧第 1 行' })
    offline = true
    await togglePageVisibility()
    await screen.findByText('模拟断连')
    window.history.pushState(null, '', `/?task=${board.tasks[1].id}&tab=overview`)
    fireEvent.popState(window)
    fireEvent.click(screen.getByRole('button', { name: '评论新侧第 1 行' }))
    fireEvent.change(screen.getByRole('textbox', { name: '意见 1' }), { target: { value: '断连期间新增的意见' } })
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    offline = false
    await togglePageVisibility()
    await waitFor(() => expect(confirm).toHaveBeenCalledOnce())
    expect((screen.getByRole('textbox', { name: '意见 1' }) as HTMLTextAreaElement).value).toBe('断连期间新增的意见')
    expect(window.location.search).toContain(`task=${target.id}`)
    expect(screen.getByRole('heading', { name: target.title, level: 2 })).toBeTruthy()
    fireEvent.click(screen.getAllByLabelText('关闭弹窗').at(-1)!)
    board.tasks = board.tasks.filter((entry) => entry.id !== target.id)
    board.revision++
    await togglePageVisibility()
    await screen.findByText('任务已在其他页面删除。当前草稿仍保留，请复制需要的内容后关闭。')
    window.history.pushState(null, '', `/?task=${target.id}&tab=discussion`)
    fireEvent.popState(window)
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(2))
    expect((screen.getByRole('textbox', { name: '意见 1' }) as HTMLTextAreaElement).value).toBe('断连期间新增的意见')
    expect(screen.getByRole('heading', { name: target.title, level: 2 })).toBeTruthy()
  })

  it('撤销认证清除详情快照，重新配对后不能复活最新台账已删除的任务', async () => {
    const board = { ...createDemoBoard(), revision: 1 }
    const target = board.tasks[0]
    window.history.replaceState(null, '', `/?task=${target.id}&tab=discussion`)
    const fetcher = stubAppBackend({ board })
    const original = fetcher.getMockImplementation()!
    let denied = false
    fetcher.mockImplementation(async (input, init) => denied && String(input).includes('/api/board')
      ? new Response(JSON.stringify({ error: 'unauthorized', message: '模拟撤销认证' }), { status: 401, headers: { 'Content-Type': 'application/json' } }) : original(input, init))
    render(<App />)
    await screen.findByRole('tab', { name: /评论与动态/ })
    denied = true
    await togglePageVisibility()
    await waitFor(() => expect(screen.queryByRole('tab')).toBeNull())
    board.tasks = board.tasks.filter((entry) => entry.id !== target.id)
    board.revision++
    denied = false
    await togglePageVisibility()
    await screen.findByText(board.tasks.find((entry) => entry.projectId === target.projectId)!.title)
    expect(screen.queryByRole('heading', { name: target.title, level: 2 })).toBeNull()
    expect(screen.queryByText('任务已在其他页面删除。当前草稿仍保留，请复制需要的内容后关闭。')).toBeNull()
  })

  it('取消真实Back恢复原历史位置，清空意见后仍能后退和前进，不覆写目标历史', async () => {
    const board = { ...createDemoBoard(), revision: 1 }
    board.projects = board.projects.map((project) => ({ ...project, path: 'E:\\test-only' }))
    const target = board.tasks[0]
    window.history.replaceState(null, '', `/?task=${target.id}&tab=overview`)
    const fetcher = stubAppBackend({ board })
    const original = fetcher.getMockImplementation()!
    fetcher.mockImplementation(async (input, init) => String(input).includes('/git?')
      ? new Response(JSON.stringify(String(input).includes('&path=')
        ? { text: '@@ -1 +1 @@\n-old\n+new', version: 'sha', binary: false, truncated: false }
        : { branch: 'main', files: [{ path: 'a.ts', index: ' ', worktree: 'M', untracked: false }], truncated: false }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      : original(input, init))
    render(<App />)
    await screen.findByRole('tab', { name: /需求与验收/ })
    await waitFor(() => expect(window.location.search).toContain('project='))
    fireEvent.click(screen.getByLabelText('关闭弹窗'))
    await waitFor(() => expect(window.location.search).not.toContain('task='))
    fireEvent.click(screen.getByText(target.title))
    fireEvent.click(await screen.findByRole('button', { name: '查看项目 Git diff' }))
    fireEvent.click(await screen.findByRole('button', { name: /a.ts/ }))
    fireEvent.click(await screen.findByRole('button', { name: '评论新侧第 1 行' }))
    fireEvent.change(screen.getByRole('textbox', { name: '意见 1' }), { target: { value: '待保存' } })
    fireEvent.click(screen.getAllByLabelText('关闭弹窗').at(-1)!)
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const size = window.history.length
    const another = board.tasks.find((entry) => entry.projectId === target.projectId && entry.id !== target.id)!
    fireEvent.click(screen.getByText(another.title))
    await waitFor(() => expect(confirm).toHaveBeenCalledOnce())
    expect(window.history.length).toBe(size)
    expect(window.location.search).toContain(`task=${target.id}`)
    confirm.mockClear()
    await actHistory('back')
    await waitFor(() => expect(confirm).toHaveBeenCalledOnce())
    await waitFor(() => expect(window.location.search).toContain(`task=${target.id}`))
    expect(window.history.length).toBe(size)
    expect(screen.getByRole('textbox', { name: '意见 1' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '删除意见 1' }))
    await actHistory('back')
    await waitFor(() => expect(screen.queryByRole('tab')).toBeNull())
    expect(window.location.search).not.toContain('task=')
    await actHistory('forward')
    await screen.findByRole('tab', { name: /需求与验收/ })
    expect(window.location.search).toContain(`task=${target.id}`)
  })

  it('刷新后自动恢复上次选中的项目、视图、筛选项、排序、搜索词、侧边栏折叠态与打开的任务详情页签', async () => {
    const user = userEvent.setup()
    const demo = createDemoBoard()
    const board: BoardData = {
      ...demo,
      revision: 1,
      projects: demo.projects.map((p) => ({ ...p, path: `C:\\repo\\${p.id}` })),
    }
    stubAppBackend({ board })

    const first = render(<App />)
    await waitFor(() => expect(screen.getByText('实现新建任务弹窗')).toBeTruthy())

    // 切换项目、视图、紧急程度筛选、排序、搜索词、折叠侧边栏
    await user.selectOptions(screen.getByLabelText('筛选项目'), 'kanban')
    await user.click(screen.getByRole('button', { name: /列表/ }))
    await user.click(screen.getByRole('button', { name: '紧急' }))
    await user.selectOptions(screen.getByLabelText('任务排序'), 'updated')
    await user.type(screen.getByLabelText('搜索任务'), '弹窗')
    await user.click(screen.getByLabelText('收起左侧菜单'))

    // 打开任务详情并切换到「Codex 执行」页签
    await user.click(screen.getByText('实现新建任务弹窗'))
    await user.click(screen.getByRole('tab', { name: /Codex 执行/ }))
    expect(screen.getByRole('tab', { name: /Codex 执行/ }).getAttribute('aria-selected')).toBe('true')

    // 模拟刷新网页（卸载再重新挂载）
    first.unmount()
    render(<App />)

    await waitFor(() => expect(screen.getByRole('tab', { name: /Codex 执行/ }).getAttribute('aria-selected')).toBe('true'))
    expect((screen.getByLabelText('筛选项目') as HTMLSelectElement).value).toBe('kanban')
    expect((screen.getByLabelText('任务排序') as HTMLSelectElement).value).toBe('updated')
    expect((screen.getByLabelText('搜索任务') as HTMLInputElement).value).toBe('弹窗')
    expect(screen.getByRole('button', { name: '紧急' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: /列表/ }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByLabelText('展开左侧菜单')).toBeTruthy()
  })

  it('记住的动态项目或打开的任务已不存在时，刷新后自动回退且不打开失效弹窗', async () => {
    const demo = createDemoBoard()
    const board: BoardData = { ...demo, revision: 1 }
    saveUiPreferences({
      section: 'tasks',
      projectId: 'deleted-project-id',
      detailId: 'KB-999',
      detailTab: 'codex',
    })
    stubAppBackend({ board })

    render(<App />)
    await waitFor(() => expect(screen.getByText(board.tasks[0].title)).toBeTruthy())

    expect((screen.getByLabelText('筛选项目') as HTMLSelectElement).value).toBe('all')
    expect(screen.queryByRole('dialog')).toBeNull()
    await waitFor(() => {
      const saved = loadUiPreferences()
      expect(saved.projectId).toBe('all')
      expect(saved.detailId).toBeNull()
    })
  })

  it('垃圾箱菜单、搜索词、项目筛选与折叠分组自动记忆，且不存在的项目分组自动回退与清理', async () => {
    const user = userEvent.setup()
    const demo = createDemoBoard()
    const trashed: TrashedTask[] = [
      { ...demo.tasks[0], trashedAt: Date.now() - 10_000 },
      { ...demo.tasks[1], trashedAt: Date.now() - 20_000 },
    ]
    stubAppBackend({ board: { ...demo, revision: 1 } })

    const view = render(
      <TrashView
        tasks={trashed}
        projects={demo.projects}
        codexModels={[]}
        boardLoaded
        disabled={false}
        onBack={vi.fn()}
        onRestore={vi.fn()}
        onPurge={vi.fn()}
        onEmpty={vi.fn()}
      />,
    )

    await user.selectOptions(screen.getByLabelText('按项目筛选垃圾箱'), 'kanban')
    await user.type(screen.getByLabelText('搜索垃圾箱任务'), '探索')
    await user.click(screen.getByLabelText('收起项目 Kanban Web'))
    view.unmount()

    // 同数据重挂载：恢复搜索词、项目筛选与收起态
    const second = render(
      <TrashView
        tasks={trashed}
        projects={demo.projects}
        codexModels={[]}
        boardLoaded
        disabled={false}
        onBack={vi.fn()}
        onRestore={vi.fn()}
        onPurge={vi.fn()}
        onEmpty={vi.fn()}
      />,
    )
    expect((screen.getByLabelText('按项目筛选垃圾箱') as HTMLSelectElement).value).toBe('kanban')
    expect((screen.getByLabelText('搜索垃圾箱任务') as HTMLInputElement).value).toBe('探索')
    expect(screen.getByLabelText('展开项目 Kanban Web')).toBeTruthy()
    second.unmount()

    // 若 kanban 的垃圾箱任务已清空（仅剩 design），刷新后自动回退到全部项目并清理过期折叠分组
    render(
      <TrashView
        tasks={[trashed[1]]}
        projects={demo.projects}
        codexModels={[]}
        boardLoaded
        disabled={false}
        onBack={vi.fn()}
        onRestore={vi.fn()}
        onPurge={vi.fn()}
        onEmpty={vi.fn()}
      />,
    )
    await waitFor(() => {
      expect((screen.getByLabelText('按项目筛选垃圾箱') as HTMLSelectElement).value).toBe('all')
      expect(loadUiPreferences().trashProject).toBe('all')
      expect(loadUiPreferences().trashCollapsedGroups).toEqual([])
    })
  })

  it('任务讨论区的动态筛选项在重新打开后保持记忆', async () => {
    const user = userEvent.setup()
    const task = createDemoBoard().tasks[0]
    const first = render(<TaskDiscussion task={task} onComment={vi.fn().mockResolvedValue(true)} />)
    await user.click(screen.getByRole('button', { name: '仅评论' }))
    expect(screen.getByRole('button', { name: '仅评论' }).getAttribute('aria-pressed')).toBe('true')
    first.unmount()

    render(<TaskDiscussion task={task} onComment={vi.fn().mockResolvedValue(true)} />)
    expect(screen.getByRole('button', { name: '仅评论' }).getAttribute('aria-pressed')).toBe('true')
  })
})

async function actHistory(direction: 'back' | 'forward') {
  const moved = new Promise<void>((resolve) => window.addEventListener('popstate', () => resolve(), { once: true }))
  await act(async () => { window.history[direction](); await moved })
}

async function togglePageVisibility() {
  for (const state of ['hidden', 'visible']) {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state as DocumentVisibilityState)
    await act(async () => { fireEvent(document, new Event('visibilitychange')) })
  }
}

describe('Codex 执行参数配置自动记忆与动态模型校验', () => {
  it('记住模型、思考强度、执行权限、审批策略和附带上下文勾选；刷新后异步加载模型也能正确恢复', async () => {
    const user = userEvent.setup()
    const demo = createDemoBoard()
    const project = { ...demo.projects[0], path: 'C:\\repo\\kanban' }
    const task = {
      ...demo.tasks[0],
      modelId: 'default',
      status: 'todo' as const,
      activity: [{ id: 'c1', kind: 'comment' as const, text: '补充说明', createdAt: 1 }],
      attachments: [{ id: '11111111-1111-4111-8111-111111111111', name: 'spec.md', size: 12, mimeType: 'text/markdown', createdAt: 1 }],
    }
    stubAppBackend({ board: { ...demo, revision: 1 } })

    const first = render(<CodexPanel task={task} project={project} initialModels={FULL_MODELS} initialModelsLoaded />)
    await waitFor(() => expect((screen.getByRole('combobox', { name: '实际模型' }) as HTMLSelectElement).disabled).toBe(false))

    await user.selectOptions(screen.getByRole('combobox', { name: '实际模型' }), 'gpt-5.4')
    await user.selectOptions(screen.getByRole('combobox', { name: '思考强度' }), 'xhigh')
    await user.selectOptions(screen.getByRole('combobox', { name: '执行权限' }), 'workspace-write')
    await user.selectOptions(screen.getByRole('combobox', { name: '审批策略' }), 'on-request')
    await user.click(screen.getByRole('checkbox', { name: /附带最近人工评论/ }))
    await user.click(screen.getByRole('checkbox', { name: /附带文本类附件正文/ }))
    first.unmount()

    // 模拟刷新：首帧 models 尚未加载，随后异步加载完成
    const second = render(<CodexPanel task={task} project={project} initialModels={[]} initialModelsLoaded={false} />)
    await waitFor(() => {
      expect((screen.getByRole('combobox', { name: '实际模型' }) as HTMLSelectElement).value).toBe('gpt-5.4')
      expect((screen.getByRole('combobox', { name: '思考强度' }) as HTMLSelectElement).value).toBe('xhigh')
    })
    expect((screen.getByRole('combobox', { name: '执行权限' }) as HTMLSelectElement).value).toBe('workspace-write')
    expect((screen.getByRole('combobox', { name: '审批策略' }) as HTMLSelectElement).value).toBe('on-request')
    expect((screen.getByRole('checkbox', { name: /附带最近人工评论/ }) as HTMLInputElement).checked).toBe(true)
    expect((screen.getByRole('checkbox', { name: /附带文本类附件正文/ }) as HTMLInputElement).checked).toBe(true)
    second.unmount()
  })

  it('上次记住的模型已不存在时绝不带入、自动回退默认模型并提示，启动请求只传 default', async () => {
    const user = userEvent.setup()
    const demo = createDemoBoard()
    const project = { ...demo.projects[0], path: 'C:\\repo\\kanban' }
    const task = { ...demo.tasks[0], modelId: 'default', status: 'todo' as const }
    const startedBodies: Record<string, unknown>[] = []
    const remainingModels: CodexModel[] = [FULL_MODELS[0]] // 仅剩 gpt-5，没有 removed-model

    saveUiPreferences({
      codexConfig: {
        model: 'removed-model',
        reasoningEffort: 'xhigh',
        permission: 'workspace-write',
        approval: 'on-request',
        includeComments: false,
        includeTextAttachments: false,
      },
    })
    stubAppBackend({
      board: { ...demo, revision: 1 },
      models: remainingModels,
      onStartCodex: (body) => startedBodies.push(body),
    })

    render(<CodexPanel task={task} project={project} initialModels={remainingModels} initialModelsLoaded />)
    await waitFor(() => expect((screen.getByRole('button', { name: '启动 Codex 执行' }) as HTMLButtonElement).disabled).toBe(false))

    const modelSelect = screen.getByRole('combobox', { name: '实际模型' }) as HTMLSelectElement
    expect(modelSelect.value).toBe('default')
    expect([...modelSelect.options].some((o) => o.value === 'removed-model')).toBe(false)
    expect(screen.getByText(/上次配置的模型「removed-model」当前不可用，已自动切换为默认模型/)).toBeTruthy()
    expect((screen.getByRole('combobox', { name: '思考强度' }) as HTMLSelectElement).value).toBe('')
    expect((screen.getByRole('combobox', { name: '执行权限' }) as HTMLSelectElement).value).toBe('workspace-write')
    expect((screen.getByRole('combobox', { name: '审批策略' }) as HTMLSelectElement).value).toBe('on-request')

    // 存储中的失效模型也应被清理
    expect(loadUiPreferences().codexConfig?.model).toBe('default')
    expect(loadUiPreferences().codexConfig?.reasoningEffort).toBe('')

    await user.click(screen.getByRole('button', { name: '启动 Codex 执行' }))
    await waitFor(() => expect(startedBodies).toHaveLength(1))
    expect(startedBodies[0].model).toBe('default')
    expect(startedBodies[0].reasoningEffort).toBeUndefined()
    expect(startedBodies[0].permission).toBe('workspace-write')
    expect(startedBodies[0].approval).toBe('on-request')
  })

  it('记住的思考强度不再受模型支持时自动重置，全权限风险确认勾选绝不自动记住', async () => {
    const demo = createDemoBoard()
    const project = { ...demo.projects[0], path: 'C:\\repo\\kanban' }
    const task = { ...demo.tasks[0], modelId: 'default', status: 'todo' as const }

    saveUiPreferences({
      codexConfig: {
        model: 'gpt-5',
        reasoningEffort: 'xhigh', // gpt-5 仅支持 low/medium/high
        permission: 'danger-full-access',
        approval: 'never',
        includeComments: false,
        includeTextAttachments: false,
      },
    })
    stubAppBackend({ board: { ...demo, revision: 1 } })

    render(<CodexPanel task={task} project={project} initialModels={FULL_MODELS} initialModelsLoaded />)
    await waitFor(() => expect((screen.getByRole('combobox', { name: '实际模型' }) as HTMLSelectElement).disabled).toBe(false))

    expect((screen.getByRole('combobox', { name: '实际模型' }) as HTMLSelectElement).value).toBe('gpt-5')
    expect((screen.getByRole('combobox', { name: '思考强度' }) as HTMLSelectElement).value).toBe('')
    expect((screen.getByRole('combobox', { name: '执行权限' }) as HTMLSelectElement).value).toBe('danger-full-access')
    const confirmBox = screen.getByRole('checkbox', { name: /我明确允许本次全权限执行/ }) as HTMLInputElement
    expect(confirmBox.checked).toBe(false)
    expect((screen.getByRole('button', { name: '启动 Codex 执行' }) as HTMLButtonElement).disabled).toBe(true)
    expect(loadUiPreferences().codexConfig?.reasoningEffort).toBe('')
  })

  it('点击刷新模型后若当前已选模型消失，立即自动切回默认模型', async () => {
    const user = userEvent.setup()
    const demo = createDemoBoard()
    const project = { ...demo.projects[0], path: 'C:\\repo\\kanban' }
    const task = { ...demo.tasks[0], modelId: 'default', status: 'todo' as const }
    stubAppBackend({ board: { ...demo, revision: 1 }, models: [FULL_MODELS[0]] })

    render(<CodexPanel task={task} project={project} initialModels={FULL_MODELS} initialModelsLoaded />)
    await waitFor(() => expect((screen.getByRole('combobox', { name: '实际模型' }) as HTMLSelectElement).disabled).toBe(false))

    await user.selectOptions(screen.getByRole('combobox', { name: '实际模型' }), 'gpt-5.4')
    expect((screen.getByRole('combobox', { name: '实际模型' }) as HTMLSelectElement).value).toBe('gpt-5.4')

    // 刷新模型返回不再包含 gpt-5.4
    await user.click(screen.getByRole('button', { name: /刷新模型/ }))
    await waitFor(() => expect((screen.getByRole('combobox', { name: '实际模型' }) as HTMLSelectElement).value).toBe('default'))
    expect(screen.getByText(/所选模型「gpt-5.4」已不在当前可用列表中/)).toBeTruthy()
    expect(loadUiPreferences().codexConfig?.model).toBe('default')
  })

  it('新建任务表单记住上次选择的默认执行模型，但模型消失时自动回退为跟随默认', async () => {
    const user = userEvent.setup()
    const demo = createDemoBoard()
    const first = render(
      <TaskForm
        projects={demo.projects}
        codexModels={FULL_MODELS}
        modelsLoaded
        modelsLoading={false}
        modelsError=""
        onRefreshModels={vi.fn()}
        initialStatus="todo"
        onClose={vi.fn()}
        onSave={vi.fn()}
        onAttachmentBusy={vi.fn()}
      />,
    )
    await user.selectOptions(screen.getByRole('combobox', { name: /默认执行模型/ }), 'gpt-5.4')
    first.unmount()

    // 模型仍存在 -> 恢复
    const second = render(
      <TaskForm
        projects={demo.projects}
        codexModels={FULL_MODELS}
        modelsLoaded
        modelsLoading={false}
        modelsError=""
        onRefreshModels={vi.fn()}
        initialStatus="todo"
        onClose={vi.fn()}
        onSave={vi.fn()}
        onAttachmentBusy={vi.fn()}
      />,
    )
    expect((screen.getByRole('combobox', { name: /默认执行模型/ }) as HTMLSelectElement).value).toBe('gpt-5.4')
    second.unmount()

    // 模型已移除 -> 自动回退到 default
    render(
      <TaskForm
        projects={demo.projects}
        codexModels={[FULL_MODELS[0]]}
        modelsLoaded
        modelsLoading={false}
        modelsError=""
        onRefreshModels={vi.fn()}
        initialStatus="todo"
        onClose={vi.fn()}
        onSave={vi.fn()}
        onAttachmentBusy={vi.fn()}
      />,
    )
    expect((screen.getByRole('combobox', { name: /默认执行模型/ }) as HTMLSelectElement).value).toBe('default')
    await waitFor(() => expect(loadUiPreferences().taskFormModelId).toBeUndefined())
  })
})

describe('主管助手状态与动态聚焦任务记忆校验', () => {
  it('刷新后恢复主管助手打开状态、设置面板展开态以及仍存在的聚焦项目与聚焦任务', async () => {
    const user = userEvent.setup()
    const demo = createDemoBoard()
    const board: BoardData = { ...demo, revision: 1 }
    const targetTask = board.tasks.find((t) => t.projectId === 'kanban' && t.status !== 'done')!
    stubAppBackend({ board })

    const first = render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: /主管助手/ })).toBeTruthy())
    await waitFor(() => expect((screen.getByRole('button', { name: /主管助手/ }) as HTMLButtonElement).disabled).toBe(false))

    await user.click(screen.getByRole('button', { name: /主管助手/ }))
    await user.click(screen.getByLabelText('主管设置'))
    await user.selectOptions(screen.getByLabelText('聚焦项目'), 'kanban')
    await user.selectOptions(screen.getByLabelText('聚焦任务'), targetTask.id)
    first.unmount()

    // 刷新重挂载：异步加载 board 与 supervisor 后恢复抽屉、设置与聚焦项
    render(<App />)
    await waitFor(() => expect(screen.getByLabelText('全局主管助手')).toBeTruthy())
    await waitFor(() => expect(screen.getByLabelText('主管配置')).toBeTruthy())
    expect((screen.getByLabelText('聚焦项目') as HTMLSelectElement).value).toBe('kanban')
    expect((screen.getByLabelText('聚焦任务') as HTMLSelectElement).value).toBe(targetTask.id)
  })

  it('主管助手上次选的聚焦任务已删除或已完成时，刷新后绝不恢复且发送消息不携带失效 taskId', async () => {
    const user = userEvent.setup()
    const demo = createDemoBoard()
    const doneTask = demo.tasks.find((t) => t.status === 'done')!
    const chatPayloads: Record<string, unknown>[] = []
    stubAppBackend({
      board: { ...demo, revision: 1 },
      onChat: (body) => chatPayloads.push(body),
    })

    // 1. 聚焦任务已删除（不在 tasks 中）
    saveUiPreferences({
      supervisorOpen: true,
      supervisorProjectId: 'kanban',
      supervisorTaskId: 'KB-DELETED',
    })
    const first = render(<App />)
    await waitFor(() => expect(screen.getByLabelText('全局主管助手')).toBeTruthy())
    expect((screen.getByLabelText('聚焦项目') as HTMLSelectElement).value).toBe('kanban')
    expect((screen.getByLabelText('聚焦任务') as HTMLSelectElement).value).toBe('')
    await waitFor(() => expect(loadUiPreferences().supervisorTaskId).toBe(''))

    fireEvent.change(screen.getByLabelText('给主管的消息'), { target: { value: '梳理进度' } })
    await user.click(screen.getByRole('button', { name: '发送' }))
    await waitFor(() => expect(chatPayloads).toHaveLength(1))
    expect(chatPayloads[0].taskId).toBeUndefined()
    first.unmount()

    // 2. 聚焦任务已进入「已完成」状态 -> 同样不恢复
    saveUiPreferences({
      supervisorOpen: true,
      supervisorProjectId: doneTask.projectId,
      supervisorTaskId: doneTask.id,
    })
    const second = render(<App />)
    await waitFor(() => expect(screen.getByLabelText('全局主管助手')).toBeTruthy())
    expect((screen.getByLabelText('聚焦任务') as HTMLSelectElement).value).toBe('')
    await waitFor(() => expect(loadUiPreferences().supervisorTaskId).toBe(''))
    second.unmount()

    // 3. 聚焦项目也已删除 -> 项目与任务一并重置
    saveUiPreferences({
      supervisorProjectId: 'deleted-proj',
      supervisorTaskId: demo.tasks[0].id,
    })
    render(
      <SupervisorDrawer
        open
        state={SUPERVISOR_STATE}
        tasks={demo.tasks}
        projects={demo.projects}
        codexModels={FULL_MODELS}
        boardLoaded
        onClose={vi.fn()}
        onStateChange={vi.fn()}
        onRefresh={vi.fn().mockResolvedValue(undefined)}
        onBoardUpdated={vi.fn()}
        onOpenTask={vi.fn()}
        onNotify={vi.fn()}
        onAddPrompt={vi.fn()}
      />,
    )
    await waitFor(() => {
      expect((screen.getByLabelText('聚焦项目') as HTMLSelectElement).value).toBe('')
      expect((screen.getByLabelText('聚焦任务') as HTMLSelectElement).value).toBe('')
      expect(loadUiPreferences().supervisorProjectId).toBe('')
      expect(loadUiPreferences().supervisorTaskId).toBe('')
    })
  })
})
