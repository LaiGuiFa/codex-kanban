import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { ExecutionBadge } from '../src/components/ExecutionBadge'
import { NotificationSettings } from '../src/components/NotificationSettings'
import { useExecutionOverview } from '../src/hooks/useExecutionOverview'
import { BoardRequestError, serviceRequest } from '../src/api'
import { createDemoBoard } from '../src/data'
import { closeDesktopNotifications, notifyOnce, saveNotificationPreferences } from '../src/desktop-notifications'

const events = vi.hoisted(() => new Map<string, Set<() => void>>())
vi.mock('../src/api', async (original) => ({ ...await original<typeof import('../src/api')>(), serviceRequest: vi.fn() }))
vi.mock('../src/sse', () => ({ isSseLive: () => true, onServerEvent: (kind: string, fn: () => void) => {
  const group = events.get(kind) ?? new Set(); group.add(fn); events.set(kind, group)
  return () => group.delete(fn)
} }))
afterEach(() => { cleanup(); events.clear(); localStorage.clear(); vi.mocked(serviceRequest).mockReset(); vi.restoreAllMocks(); vi.unstubAllGlobals() })
const summary = { taskId: 'KB-001', runId: 'r1', status: 'running' as const, updatedAt: 1, pendingApprovalCount: 0 }
const emit = (kind: string) => act(() => { for (const fn of events.get(kind) ?? []) fn() })

it('摘要按钮显示状态与活动时间，点击进入执行而不触发外层', () => {
  const outer = vi.fn(), open = vi.fn()
  render(<div onClick={outer}><ExecutionBadge summary={{ ...summary, status: 'waiting_approval', pendingApprovalCount: 2 }} onOpen={open} /></div>)
  fireEvent.click(screen.getByRole('button', { name: /待审批（2）/ }))
  expect(open).toHaveBeenCalledOnce(); expect(outer).not.toHaveBeenCalled()
})

it('批量请求合并事件，删除任务不保留摘要，断开认证清理且忽略迟到请求', async () => {
  const tasks = [{ ...createDemoBoard().tasks[0], id: 'KB-001' }]
  let resolve: ((value: unknown) => void) | undefined
  vi.mocked(serviceRequest).mockImplementation(() => new Promise((done) => { resolve = done }))
  const { result, rerender } = renderHook(({ connected, tasks: current }) => useExecutionOverview(connected, current, vi.fn()), { initialProps: { connected: true, tasks } })
  emit('codex'); emit('codex')
  expect(serviceRequest).toHaveBeenCalledTimes(1)
  await act(async () => { resolve?.({ summaries: [summary] }) })
  expect(serviceRequest).toHaveBeenCalledTimes(2)
  expect(result.current.summaries).toHaveLength(1)
  rerender({ connected: true, tasks: [] })
  await act(async () => { resolve?.({ summaries: [summary] }) })
  expect(result.current.summaries).toEqual([])
  emit('codex'); rerender({ connected: false, tasks })
  await act(async () => { resolve?.({ summaries: [summary] }) })
  expect(result.current.summaries).toEqual([])
})

it('摘要认证拒绝会通知工作区清理私有数据', async () => {
  vi.mocked(serviceRequest).mockRejectedValue(new BoardRequestError(401, '已撤销'))
  const denied = vi.fn()
  const { result } = renderHook(() => useExecutionOverview(true, [], vi.fn(), denied))
  await waitFor(() => expect(denied).toHaveBeenCalledOnce())
  expect(result.current.summaries).toEqual([])
})

function notifications() {
  const notices: { title: string; options: NotificationOptions }[] = []
  const requestPermission = vi.fn().mockResolvedValue('denied')
  class Notice {
    static permission = 'granted'
    static requestPermission = requestPermission
    onclick = null
    close() {}
    constructor(title: string, options: NotificationOptions) { notices.push({ title, options }) }
  }
  vi.stubGlobal('Notification', Notice)
  let lock = Promise.resolve()
  vi.spyOn(navigator, 'locks', 'get').mockReturnValue({ request: (_name: string, fn: () => void) => { lock = lock.then(fn); return lock } } as unknown as LockManager)
  return { notices, requestPermission }
}

it('权限仅由人工开启，拒绝不影响操作；默认隐藏标题，跨标签页原子去重', async () => {
  // jsdom 默认没有 Web Locks，使用与浏览器相同的串行锁契约。
  Object.defineProperty(navigator, 'locks', { configurable: true, get: () => undefined })
  const { notices, requestPermission } = notifications()
  render(<NotificationSettings />)
  expect(requestPermission).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: '开启通知' }))
  await screen.findByText(/通知未获授权/)
  saveNotificationPreferences({ enabled: true, showTitle: false })
  await Promise.all([1, 2].map(() => notifyOnce('same-event', 'KB-001', '秘密标题', '待审批', vi.fn(), () => true)))
  expect(notices).toHaveLength(1)
  expect(JSON.stringify(notices)).not.toContain('秘密标题')
})

it('首次加载与重连不补发历史通知，只有新状态提醒', async () => {
  Object.defineProperty(navigator, 'locks', { configurable: true, get: () => undefined })
  const { notices } = notifications()
  saveNotificationPreferences({ enabled: true, showTitle: false })
  const tasks = [{ ...createDemoBoard().tasks[0], id: 'KB-001', status: 'todo' as const }]
  vi.mocked(serviceRequest).mockResolvedValue({ summaries: [{ ...summary, status: 'failed' }] })
  renderHook(() => useExecutionOverview(true, tasks, vi.fn()))
  await waitFor(() => expect(serviceRequest).toHaveBeenCalled())
  await act(async () => {})
  expect(notices).toHaveLength(0)
  vi.mocked(serviceRequest).mockResolvedValue({ summaries: [summary] }); emit('codex'); await act(async () => {})
  vi.mocked(serviceRequest).mockResolvedValue({ summaries: [{ ...summary, status: 'waiting_approval', pendingApprovalCount: 1 }] }); emit('codex')
  await waitFor(() => expect(notices).toHaveLength(1))
  vi.mocked(serviceRequest).mockResolvedValue({ summaries: [{ ...summary, runId: 'r2', status: 'failed' }] }); emit('status')
  await act(async () => {})
  expect(notices).toHaveLength(1)
})

it('后台仍提醒新审批和待验收，同轮不同审批分别提醒，同一审批去重', async () => {
  Object.defineProperty(navigator, 'locks', { configurable: true, get: () => undefined })
  const { notices } = notifications()
  saveNotificationPreferences({ enabled: true, showTitle: false })
  const tasks = [{ ...createDemoBoard().tasks[0], id: 'KB-001', status: 'todo' as const }]
  vi.mocked(serviceRequest).mockResolvedValue({ summaries: [summary], acceptance: [] })
  renderHook(() => useExecutionOverview(true, tasks, vi.fn()))
  await act(async () => {})
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  fireEvent(document, new Event('visibilitychange'))
  for (const approvalKey of ['a1', 'a1', 'a1,a2', 'a2']) {
    vi.mocked(serviceRequest).mockResolvedValue({ summaries: [{ ...summary, status: 'waiting_approval', pendingApprovalCount: 1, approvalKey }], acceptance: [] })
    emit('codex'); await act(async () => {})
  }
  expect(notices).toHaveLength(2)
  // 看板在后台仍保留旧 todo；验收通知以服务端轻量快照为准。
  vi.mocked(serviceRequest).mockResolvedValue({ summaries: [], acceptance: [{ taskId: 'KB-001', eventId: 'accept-1' }] })
  emit('board'); await act(async () => {})
  expect(notices).toHaveLength(3)
  expect(notices[2].title).toContain('待验收')
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  fireEvent(document, new Event('visibilitychange')); await act(async () => {})
  expect(notices).toHaveLength(3)
})

it('旧失败执行不压制新的验收通知，撤销会废弃等待锁的通知', async () => {
  Object.defineProperty(navigator, 'locks', { configurable: true, get: () => undefined })
  const { notices } = notifications()
  saveNotificationPreferences({ enabled: true, showTitle: false })
  const tasks = [{ ...createDemoBoard().tasks[0], id: 'KB-001' }]
  vi.mocked(serviceRequest).mockResolvedValue({ summaries: [{ ...summary, status: 'failed' }], acceptance: [] })
  renderHook(() => useExecutionOverview(true, tasks, vi.fn()))
  await act(async () => {})
  vi.mocked(serviceRequest).mockResolvedValue({ summaries: [{ ...summary, status: 'failed' }], acceptance: [{ taskId: 'KB-001', eventId: 'accept-new' }] })
  emit('board'); await act(async () => {})
  expect(notices).toHaveLength(1)
  expect(notices[0].title).toContain('待验收')
  let finish: (() => void) | undefined
  vi.spyOn(navigator, 'locks', 'get').mockReturnValue({ request: (_name: string, fn: () => void) => new Promise<void>((resolve) => { finish = () => { fn(); resolve() } }) } as unknown as LockManager)
  const pending = notifyOnce('after-revoke', 'KB-001', '', '待审批', vi.fn(), () => true)
  closeDesktopNotifications(); finish?.(); await pending
  expect(notices).toHaveLength(1)
})
