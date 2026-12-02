import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { EvidenceDiff } from '../src/components/EvidenceDiff'
import { ReviewPanel, summarizeReviews } from '../src/ReviewPanel'
import { serviceRequest } from '../src/api'
import { createDemoBoard } from '../src/data'
import type { CodeReviewRun } from '../src/supervisor-types'

vi.mock('../src/api', async (original) => ({ ...await original<typeof import('../src/api')>(), serviceRequest: vi.fn() }))
const request = vi.mocked(serviceRequest)
const ref = { id: '00000000-0000-4000-8000-000000000001', version: 'a'.repeat(64), capturedAt: 1, files: 1, excluded: 0, partial: false }
const round = { runId: 'round-one', startedAt: 1, start: ref, end: ref }
const summary = { revision: 'r', initial: ref, rounds: [round, { ...round, runId: 'round-two' }], policy: '仅采集约定范围的文本' }
const comparison = { version: 'c', before: ref, after: ref, beforeBranch: 'main', afterBranch: 'main', beforeHead: null, afterHead: null, files: [{ path: 'sample.txt', change: 'modified' }], limitations: ['不是作者归属'] }
afterEach(() => { cleanup(); vi.resetAllMocks(); vi.restoreAllMocks() })

it('历史视图只读，切换文件/轮次不丢弃清理结果或卡住按钮', async () => {
  let resolveClear!: (value: unknown) => void
  request.mockImplementation(async (path, method) => {
    if (method === 'POST') return new Promise((done) => { resolveClear = done })
    if (path.includes('&path=')) return { text: '@@ -1 +1 @@\n-old\n+new', truncated: false, binary: false }
    if (path.includes('/compare?')) return comparison
    return summary
  })
  vi.spyOn(window, 'confirm').mockReturnValue(true)
  render(<EvidenceDiff taskId="KB-001" taskVersion={2} projectPath="E:\\test-only" view="round" />)
  const file = await screen.findByRole('button', { name: /sample.txt/ })
  fireEvent.click(screen.getByRole('button', { name: '清理本任务内容快照' }))
  await waitFor(() => expect(resolveClear).toBeTypeOf('function'))
  fireEvent.click(file)
  fireEvent.change(screen.getByRole('combobox', { name: '选择执行轮次' }), { target: { value: 'round-two' } })
  await act(async () => { resolveClear({ cleared: true }) })
  await waitFor(() => expect((screen.getByRole('button', { name: '清理本任务内容快照' }) as HTMLButtonElement).disabled).toBe(false))
  expect(request.mock.calls.filter(([, method]) => method === 'POST')).toHaveLength(1)
  expect(request.mock.calls.find(([, method]) => method === 'POST')?.[2]).toMatchObject({ expectedVersion: 2, expectedRevision: 'r', confirmed: true })
  expect(screen.queryByRole('button', { name: /评论新侧/ })).toBeNull()
})

it('历史缺失明确提示不可用，旧会话没有轮次时不伪造记录', async () => {
  request.mockResolvedValue({ revision: 'r', initialUnavailable: '无法追溯初始内容', rounds: [], policy: '约定范围' })
  render(<EvidenceDiff taskId="KB-001" taskVersion={2} projectPath="E:\\test-only" view="round" />)
  expect(await screen.findByText(/旧会话不会补造历史快照/)).toBeTruthy()
  expect(screen.getByText('无法追溯初始内容')).toBeTruthy()
  expect(request.mock.calls.some(([path]) => path.includes('/compare?'))).toBe(false)
})

it('绑定报告待核对或已变化时不显示绿色通过，人工核对结果不会被旧轮询覆盖', async () => {
  const demo = createDemoBoard()
  const task = { ...demo.tasks[0], status: 'in_review' as const }
  const review: CodeReviewRun = { id: 'review', taskId: task.id, projectId: task.projectId, taskVersion: 1, title: task.title, cwd: 'E:\\test-only', model: 'default', createdAt: 1, updatedAt: 2, status: 'completed', output: '', contentEvidence: ref, evidenceCheck: { state: 'matching', checkedAt: 2, reason: '结束时一致' }, report: { verdict: 'pass', summary: '模型原结论', findings: [] } }
  expect(summarizeReviews([{ ...review, evidenceCheck: undefined }]).latestVerdict).toBe('needs_evidence')
  expect(summarizeReviews([{ ...review, contentEvidence: undefined, evidenceCheck: { state: 'unavailable', checkedAt: 3, reason: '快照未建立' } }]).latestVerdict).toBe('needs_evidence')
  expect(summarizeReviews([{ ...review, evidenceCheck: { state: 'changed', checkedAt: 3, reason: 'changed' } }]).latestVerdict).toBe('needs_evidence')
  request.mockImplementation(async (path) => path.includes('/evidence/check?') ? { state: 'changed', checkedAt: 10, reason: '内容已经变化' } : { reviews: [review] })
  const status = vi.fn()
  render(<ReviewPanel task={task} project={demo.projects[0]} reworkCount={0} maxReworkCycles={3} onOpenSupervisor={vi.fn()} onRefreshSupervisor={async () => {}} onStatusSummary={status} />)
  expect(await screen.findByText('审查通过')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '核对当前内容版本' }))
  expect(await screen.findByText('内容版本待核对，原报告称通过')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '刷新' }))
  await waitFor(() => expect(request.mock.calls.filter(([path]) => path.endsWith('/reviews')).length).toBeGreaterThan(1))
  expect(screen.getByText('内容版本待核对，原报告称通过')).toBeTruthy()
  expect(screen.queryByText('审查通过')).toBeNull()
  expect(status.mock.calls.at(-1)?.[0].latestVerdict).toBe('needs_evidence')
  expect(screen.getByText('模型原结论')).toBeTruthy()
})
